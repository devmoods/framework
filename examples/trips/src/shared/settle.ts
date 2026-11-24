export interface Expense {
  id: string;
  /** In øre */
  amount: number;
  paidById: string;
  sharedBy: string[];
}

export interface Payment {
  from: string;
  to: string;
  amount: number;
}

/**
 * What everybody has coming (or owes, when negative), in øre. It always adds
 * up to zero: the øre that can not be split go to the first ones.
 */
export function getBalances(expenses: Expense[]) {
  const balances = new Map<string, number>();
  const add = (userId: string, amount: number) =>
    balances.set(userId, (balances.get(userId) ?? 0) + amount);

  for (const { amount, paidById, sharedBy } of expenses) {
    // Sorted, so all devices give the same person the last øre.
    const people = [...new Set(sharedBy)].sort();
    if (people.length === 0) {
      continue;
    }
    const share = Math.floor(amount / people.length);
    const rest = amount - share * people.length;
    add(paidById, amount);
    people.forEach((userId, index) =>
      add(userId, -(share + (index < rest ? 1 : 0))),
    );
  }
  return balances;
}

/**
 * Who should pay whom. The one who owes the most pays the one who has the
 * most coming, until all is settled. That is at most one payment less than
 * there are people.
 */
export function settle(balances: Map<string, number>): Payment[] {
  const byAmount = (a: [string, number], b: [string, number]) =>
    b[1] - a[1] || (a[0] < b[0] ? -1 : 1);

  const payments: Payment[] = [];
  const open = [...balances].filter(([, amount]) => amount !== 0);

  while (open.length > 1) {
    open.sort(byAmount);
    const creditor = open[0]!;
    const debtor = open.at(-1)!;
    const amount = Math.min(creditor[1], -debtor[1]);
    if (amount <= 0) {
      break;
    }
    payments.push({ from: debtor[0], to: creditor[0], amount });
    creditor[1] -= amount;
    debtor[1] += amount;
    for (const entry of [creditor, debtor]) {
      if (entry[1] === 0) {
        open.splice(open.indexOf(entry), 1);
      }
    }
  }
  return payments;
}

import { sql } from '@devmoods/express-extras';

import { postgres } from './setup.js';
import { getOrCreateUserByEmail } from './users.js';

const TITLE = 'Spring dugnad in Solbakken';

/**
 * A spring dugnad for `ola@example.com`, `kari@example.com` and Nils. Does
 * nothing when it is there already.
 */
export async function seed() {
  const ola = (await getOrCreateUserByEmail('ola@example.com'))!;
  const seeded = await postgres.first(
    sql`SELECT 1 FROM projects WHERE created_by = ${ola.id} AND title = ${TITLE}`,
  );
  if (seeded) {
    return;
  }
  const kari = (await getOrCreateUserByEmail('kari@example.com'))!;
  const nils = (await getOrCreateUserByEmail('nils@example.com'))!;

  await postgres.transaction(async () => {
    await postgres.query(sql`
      UPDATE users SET name = CASE email
        WHEN 'ola@example.com' THEN 'Ola Nordmann'
        WHEN 'kari@example.com' THEN 'Kari Nordmann'
        WHEN 'nils@example.com' THEN 'Nils Hansen'
      END
      WHERE id = ANY(${[ola.id, kari.id, nils.id]})
    `);

    const project = await postgres.get<{ id: string }>(sql`
      INSERT INTO projects ${sql.spreadInsert({
        title: TITLE,
        description:
          'Coffee and waffles at 10 in the yard. Bring gloves. We stop at 15.',
        happens_on: nextSaturday(),
        created_by: ola.id,
      })}
      RETURNING id
    `);

    await postgres.query(sql`
      INSERT INTO project_members ${sql.spreadInsert([
        { project_id: project.id, user_id: ola.id, role: 'owner' },
        { project_id: project.id, user_id: kari.id, role: 'member' },
        { project_id: project.id, user_id: nils.id, role: 'member' },
      ])}
    `);

    const task = (
      title: string,
      assignee: string | null,
      status: 'todo' | 'doing' | 'done' = 'todo',
      notes = '',
    ) => ({
      project_id: project.id,
      title,
      notes,
      status,
      assignee_id: assignee,
      created_by: ola.id,
    });

    const tasks = await postgres.all<{ id: string; title: string }>(sql`
      INSERT INTO tasks ${sql.spreadInsert([
        task('Rent a skip for garden waste', ola.id, 'done'),
        task(
          'Make waffle batter',
          kari.id,
          'doing',
          'Two batches, one without gluten.',
        ),
        task('Rake the lawn', null),
        task('Paint the bench by the sandpit', nils.id),
        task(
          'Clean the bike shed',
          null,
          'todo',
          'Bikes without a tag go to the skip.',
        ),
        task('Wash the windows in the stairwell', null),
      ])}
      RETURNING id, title
    `);

    const waffles = tasks.find((row) => row.title.startsWith('Make waffle'))!;
    await postgres.query(sql`
      INSERT INTO comments ${sql.spreadInsert([
        {
          task_id: waffles.id,
          author_id: ola.id,
          body: 'I can bring the irons.',
        },
        {
          task_id: waffles.id,
          author_id: kari.id,
          body: 'Great, I have the jam.',
        },
      ])}
    `);
  });
}

function nextSaturday(from = new Date()) {
  const date = new Date(from);
  date.setDate(date.getDate() + ((6 - date.getDay() + 7) % 7 || 7));
  return date.toISOString().slice(0, 10);
}

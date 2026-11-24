import { useActionState } from 'react';

import { getErrorMessage } from './fetch.js';

interface FormState {
  state: 'initial' | 'success' | 'error';
  error: string | null;
  /** What the user typed, so a failed submit does not clear the form. */
  values: Record<string, string>;
}

const initialState: FormState = { state: 'initial', error: null, values: {} };

/** State for a `<form action={form.action}>`. */
export function useForm(
  submit: (values: Record<string, string>) => Promise<unknown>,
) {
  const [state, action, isPending] = useActionState(
    async (_: FormState, formData: FormData | null): Promise<FormState> => {
      if (formData == null) {
        return initialState;
      }
      const values = Object.fromEntries(formData) as Record<string, string>;
      try {
        await submit(values);
        return { ...initialState, state: 'success' };
      } catch (error) {
        return { state: 'error', error: getErrorMessage(error), values };
      }
    },
    initialState,
  );

  return { ...state, action, isPending };
}

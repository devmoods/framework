import { useActionState } from 'react';

export const jsonStringifyFormData = (formData: FormData) => {
  return JSON.stringify(Object.fromEntries(formData.entries()));
};

interface ActionState<T> {
  state: 'initial' | 'success' | 'error';
  defaultValues?: T | null;
}

export function useForm<T, U>(
  fn: (formData: FormData) => U | Promise<U>,
  defaultValues: T | null = null,
) {
  const [state, formAction, isPending] = useActionState(
    async function action(
      prevState: ActionState<T>,
      formData: FormData | null,
    ): Promise<ActionState<T>> {
      if (formData == null) {
        return {
          state: 'initial',
          defaultValues: null,
        };
      }
      const formValues = Object.fromEntries(formData.entries()) as unknown as T;
      try {
        await fn(formData);
      } catch {
        return {
          state: 'error',
          defaultValues: formValues,
        };
      }
      return {
        state: 'success',
        defaultValues: null,
      };
    },
    {
      state: 'initial',
      defaultValues,
    },
  );

  return {
    ...state,
    action: formAction,
    isPending,
    resetState: () => formAction(null),
    hasErrors: state.state === 'error',
  };
}

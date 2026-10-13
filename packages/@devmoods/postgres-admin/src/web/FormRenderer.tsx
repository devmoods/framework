import { Button, Spacer, Stack } from '@devmoods/ui';
import {
  Field,
  type FormBaseSchema,
  type FormRendererProps,
} from '@devmoods/ui/forms';
import { SubmissionErrors } from '@devmoods/ui/forms/widgets';
import { type SubmitEventHandler } from 'react';

export function FormRenderer<T extends FormBaseSchema>({
  onSubmit,
  steps,
  submissionErrors,
  submissionState,
  clearSubmission,
  submitButtonText = 'Submit',
}: FormRendererProps<T> & { submitButtonText?: string | null }) {
  const handleSubmit: SubmitEventHandler<HTMLFormElement> = (e) => {
    e.preventDefault();

    onSubmit(e);
  };

  return (
    <Stack as="form" onSubmit={handleSubmit} noValidate>
      {submissionState === 'failed' && (
        <SubmissionErrors errors={submissionErrors} onClose={clearSubmission} />
      )}

      {steps.flatMap((step) => {
        return Object.keys(step.fields).map((field) => {
          return <Field key={field} {...step.fields[field]} />;
        });
      })}

      <Spacer height="s" />

      {submitButtonText != null && (
        <Button
          type="submit"
          style={{ alignSelf: 'flex-start' }}
          disabled={submissionState === 'submitting'}
        >
          {submissionState === 'submitting'
            ? 'Submitting...'
            : submitButtonText}
        </Button>
      )}
    </Stack>
  );
}

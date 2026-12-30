import {
  Form,
  SubmissionError,
  type FormBaseSchema,
  type SchemaValueType,
  type SubmitHandler,
} from '@devmoods/forms';

import { FormRenderer } from './FormRenderer.js';
import { useUpdateTableRowMutation } from './queries.js';
import {
  getFormSchema,
  hasInvalidChange,
  prepareRowValues,
} from './rowValues.js';

import { type TableDefinition, type UnknownTableRow } from '../types.js';

interface RowFormProps {
  table: TableDefinition;
  pk: string | null;
  initialValues: UnknownTableRow;
  onSubmit: () => void;
}

export function RowForm({ table, pk, initialValues, onSubmit }: RowFormProps) {
  const mutation = useUpdateTableRowMutation(table.tableId);

  const schema = getFormSchema(table, pk == null);

  const handleSubmit: SubmitHandler<FormBaseSchema> = async ({
    values,
    errors,
    isValid,
  }) => {
    const changes = prepareRowValues(
      table,
      values,
      pk == null ? null : initialValues,
    );

    if (pk == null ? !isValid : hasInvalidChange(changes, errors)) {
      throw new SubmissionError({});
    }

    if (pk == null || Object.keys(changes).length > 0) {
      await mutation.mutateAsync({ pk, data: changes });
    }
    onSubmit();
  };

  return (
    <Form
      initialValues={initialValues as unknown as SchemaValueType<typeof schema>}
      schema={schema}
      name={table.tableId}
      component={FormRenderer}
      onSubmit={handleSubmit}
    />
  );
}

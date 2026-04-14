import { CircularProgress, Modal } from '@devmoods/ui';
import {
  Form,
  SubmissionError,
  type FormBaseSchema,
  type SchemaValueType,
  type SubmitHandler,
} from '@devmoods/ui/forms';
import { useNavigate, useParams } from 'react-router';

import { FormRenderer } from './FormRenderer.js';
import { useTableRowData, useUpdateTableRowMutation } from './queries.js';

import { type TableDefinition } from '../types.js';

interface RowEditorModalProps {
  table: TableDefinition;
}

export function RowEditorModal({ table }: RowEditorModalProps) {
  const { pk = null } = useParams<'pk'>();

  const navigate = useNavigate();
  const mutation = useUpdateTableRowMutation(table.tableName);

  const { data: initialValues = {}, isLoading } = useTableRowData(
    table.tableName,
    pk,
  );

  const handleSubmit: SubmitHandler<FormBaseSchema> = async ({
    values,
    isValid,
  }) => {
    if (!isValid) {
      throw new SubmissionError({});
    }

    await mutation.mutateAsync({ pk, data: values });
    navigate('..', { replace: true });
  };

  const title = pk == null ? 'Add row' : `Edit row ${pk}`;

  return (
    <Modal
      title={title}
      isOpen
      onDismiss={() => navigate('..', { replace: true })}
    >
      {isLoading ? (
        <CircularProgress />
      ) : (
        <Form
          initialValues={
            initialValues as unknown as SchemaValueType<typeof table.schema>
          }
          schema={table.schema}
          name={table.tableName}
          component={FormRenderer}
          onSubmit={handleSubmit}
        />
      )}
    </Modal>
  );
}

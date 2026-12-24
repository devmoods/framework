import {
  Form,
  SubmissionError,
  type FormBaseSchema,
  type SchemaValueType,
  type SubmitHandler,
} from '@devmoods/forms';
import { CircularProgress, Modal } from '@devmoods/ui';
import { useParams } from 'react-router';

import { FormRenderer } from './FormRenderer.js';
import { formatRecordLabel } from './labels.js';
import { useTableRowData, useUpdateTableRowMutation } from './queries.js';
import { RowReferences } from './RowReferences.js';
import {
  getFormSchema,
  hasInvalidChange,
  prepareRowValues,
} from './rowValues.js';
import { useTableConfig } from './state.js';
import { useCloseModal } from './useCloseModal.js';

import { type TableDefinition } from '../types.js';

interface RowEditorModalProps {
  table: TableDefinition;
}

export function RowEditorModal({ table }: RowEditorModalProps) {
  const { pk = null } = useParams<'pk'>();

  const closeModal = useCloseModal();
  const mutation = useUpdateTableRowMutation(table.tableId);
  const tableConfig = useTableConfig();

  const { data, isLoading } = useTableRowData(table.tableId, pk);
  const initialValues = data ?? {};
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
    closeModal();
  };

  const recordLabel = tableConfig[table.tableId]?.recordLabel;
  const title =
    pk == null
      ? `Add ${tableConfig[table.tableId]?.displayName || table.tableName}`
      : `Edit ${
          recordLabel && initialValues
            ? formatRecordLabel(recordLabel, initialValues).trim() || pk
            : pk
        }`;

  return (
    <Modal title={title} isOpen onDismiss={closeModal}>
      {pk != null && <RowReferences table={table} pk={pk} />}

      {isLoading ? (
        <CircularProgress />
      ) : (
        <Form
          initialValues={
            initialValues as unknown as SchemaValueType<typeof schema>
          }
          schema={schema}
          name={table.tableId}
          component={FormRenderer}
          onSubmit={handleSubmit}
        />
      )}
    </Modal>
  );
}

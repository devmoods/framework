import { Modal } from '@devmoods/ui';
import { usePrefetchQuery } from '@tanstack/react-query';
import { useParams } from 'react-router';

import { formatRecordLabel } from './labels.js';
import { forms, LazyForm } from './LazyForm.js';
import { useTableRowData } from './queries.js';
import { RowReferences } from './RowReferences.js';
import { useTableConfig } from './state.js';
import { useCloseModal } from './useCloseModal.js';

import { type TableDefinition } from '../types.js';

export function RowEditorModal({ table }: { table: TableDefinition }) {
  const { pk = null } = useParams<'pk'>();
  const closeModal = useCloseModal();
  const tableConfig = useTableConfig();

  // Start the download before the row query suspends.
  usePrefetchQuery(forms);
  const { data } = useTableRowData(table.tableId, pk);
  const initialValues = data ?? {};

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

      <LazyForm>
        {({ RowForm }) => (
          <RowForm
            table={table}
            pk={pk}
            initialValues={initialValues}
            onSubmit={closeModal}
          />
        )}
      </LazyForm>
    </Modal>
  );
}

export function TableConfigEditorModal({ table }: { table: TableDefinition }) {
  const onDismiss = useCloseModal();

  return (
    <Modal title={`UI for ${table.tableName}`} onDismiss={onDismiss}>
      <LazyForm>
        {({ TableConfigEditor }) => (
          <TableConfigEditor table={table} onSubmit={onDismiss} />
        )}
      </LazyForm>
    </Modal>
  );
}

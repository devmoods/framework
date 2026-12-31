import { Modal } from '@devmoods/ui';
import { usePrefetchQuery } from '@tanstack/react-query';
import { useParams } from 'react-router';

import { formatRecordLabel } from './labels.js';
import { forms, LazyForm } from './LazyForm.js';
import { useDatabase, useRowReferences, useTableRowData } from './queries.js';
import { RowReferences } from './RowReferences.js';
import { useTableConfig } from './state.js';
import { useCloseModal } from './useCloseModal.js';

import { type TableDefinition } from '../types.js';

export function RowEditorModal({ table }: { table: TableDefinition }) {
  const { pk = null } = useParams<'pk'>();
  const closeModal = useCloseModal();
  const tableConfig = useTableConfig();

  usePrefetchQuery(forms);
  const { data, isPending } = useTableRowData(table.tableId, pk);
  const { data: database } = useDatabase({ refetchOnMount: pk != null });
  const canHaveReferences =
    pk != null &&
    Object.values(database.tables).some((other) =>
      other.belongsTo.some((b) => b.belongsToTableId === table.tableId),
    );
  const references = useRowReferences(
    table.tableId,
    canHaveReferences ? pk : null,
  );

  // The row and its references load together. Only the row holds up the form.
  if (isPending) {
    return null;
  }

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
      {canHaveReferences && (
        <RowReferences query={references} tables={database.tables} />
      )}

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

import { Modal } from '@devmoods/ui';
import {
  defineSchema,
  Form,
  SubmissionError,
  type SchemaValueType,
  type SubmitHandler,
} from '@devmoods/ui/forms';
import { useCallback, useMemo } from 'react';
import isDeepEqual from 'react-fast-compare';
import { useNavigate } from 'react-router';

import { FormRenderer } from './FormRenderer.js';
import {
  defaultConfig,
  useSetTableConfig,
  useTableConfig,
  type TableConfig,
} from './state.js';

import { displayTypes, type TableDefinition } from '../types.js';

export function TableConfigEditorModal({ table }: { table: TableDefinition }) {
  const navigate = useNavigate();
  const onDismiss = () => navigate('..', { replace: true });
  return (
    <>
      <Modal title={`UI for ${table.tableName}`} onDismiss={onDismiss}>
        <TableConfigEditor table={table} onSubmit={onDismiss} />
      </Modal>
    </>
  );
}

export function TableConfigEditor({
  table,
  onSubmit,
}: {
  table: TableDefinition;
  onSubmit: () => void;
}) {
  const tableConfig = useTableConfig();
  const initialValues = tableConfig[table.tableName] ?? defaultConfig;
  const setTableConfig = useSetTableConfig();

  const schema = useMemo(
    () =>
      defineSchema({
        type: 'object',
        properties: {
          displayName: {
            type: 'string',
            title: 'Display name',
          },
          recordLabel: {
            type: 'string',
            title: 'Record label',
            description: 'Use placeholders such as {{ name }} or {{ email }}',
          },
          columns: {
            type: 'object',
            properties: Object.fromEntries(
              table.columnNames
                .concat(table.relatedColumnNames)
                .map((column) => [
                  column,
                  {
                    type: 'object',
                    title: `Column ${column}`,
                    properties: {
                      displayName: {
                        type: 'string',
                        title: 'Display name',
                      },
                      displayType: {
                        type: 'string',
                        title: 'Display type',
                        enum: [''].concat(Array.from(displayTypes)),
                        $bitiforms: {
                          widget: 'SelectWidget',
                        },
                      },
                      visible: { type: 'boolean', title: 'Visible' },
                    },
                    if: {
                      properties: { displayType: { const: 'format-string' } },
                    },
                    then: {
                      type: 'object',
                      properties: {
                        valueTemplate: {
                          title: 'Value template',
                          type: 'string',
                          description: `Use placeholders like {{ ${column} }}`,
                        },
                      },
                    },
                  },
                ]),
            ),
          },
        },
      }),
    [table.columnNames, table.relatedColumnNames],
  );

  const save = useCallback(
    (values: SchemaValueType<typeof schema>) => {
      if (!isDeepEqual(values, tableConfig)) {
        setTableConfig(table.tableName, values as unknown as TableConfig);
      }
    },
    [table.tableName, setTableConfig, tableConfig],
  );

  const handleSubmit: SubmitHandler<typeof schema> = async ({
    values,
    isValid,
    errors,
  }) => {
    if (!isValid) {
      throw new SubmissionError(errors);
    }
    save(values);
    onSubmit();
  };

  if (!initialValues) {
    return null;
  }

  return (
    <Form
      initialValues={initialValues as unknown as SchemaValueType<typeof schema>}
      //  onFormValuesChanged={save}
      schema={schema}
      onSubmit={handleSubmit}
      render={(props) => <FormRenderer {...props} submitButtonText="Save" />}
    />
  );
}

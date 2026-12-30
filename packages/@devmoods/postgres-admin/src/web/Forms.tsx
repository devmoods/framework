import { FormConfigProvider } from '@devmoods/forms';
import { widgets as defaultWidgets } from '@devmoods/forms-ui';
import { type ReactNode } from 'react';

import {
  ChoiceWidget,
  DateColumnWidget,
  DateTimeWidget,
  isJson,
  JsonWidget,
  LongTextWidget,
} from './columnWidgets.js';
import { ForeignKeyWidget } from './ForeignKeyWidget.js';

export { AddFilterForm } from './AddFilterForm.js';
export { RowForm } from './RowForm.js';
export { TableConfigEditor } from './TableConfigEditor.js';

const widgets = {
  ...defaultWidgets,
  ForeignKeyWidget,
  ChoiceWidget,
  DateColumnWidget,
  DateTimeWidget,
  JsonWidget,
  LongTextWidget,
};

const formats = { json: isJson };

export function FormProvider({ children }: { children: ReactNode }) {
  return (
    <FormConfigProvider widgets={widgets} formats={formats}>
      {children}
    </FormConfigProvider>
  );
}

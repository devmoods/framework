import { Form, type FormBaseSchema } from '@devmoods/forms';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { isJson } from './columnWidgets.js';
import { FormRenderer } from './FormRenderer.js';
import { FormProvider } from './Forms.js';

// It reads the CSRF token from the document when it is imported.
vi.mock('./api.client.js', () => ({}));

beforeAll(() => {
  vi.stubEnv('TZ', 'Europe/Oslo');
});

afterAll(() => {
  vi.unstubAllEnvs();
});

function render(property: object, value: unknown) {
  const form = createElement(Form<FormBaseSchema>, {
    schema: {
      type: 'object',
      properties: { field: { type: 'string', title: 'Field', ...property } },
    } as FormBaseSchema,
    initialValues: { field: value } as never,
    onSubmit: () => {},
    component: FormRenderer,
  });

  // oxlint-disable-next-line react/no-children-prop -- no JSX in .spec.ts
  return renderToStaticMarkup(createElement(FormProvider, { children: form }));
}

const inputValues = (html: string) =>
  Array.from(html.matchAll(/<input[^>]* value="([^"]*)"/g), ([, v]) => v);

const widget = (name: string, widgetProps = {}) => ({
  'x-form': { widget: name, widgetProps },
});

test('DateColumnWidget has a date picker, but a text field for infinity', () => {
  const picker = render(widget('DateColumnWidget'), '2027-01-01');

  expect(picker).toContain('aria-haspopup="dialog"');
  expect(render(widget('DateColumnWidget'), null)).toContain(
    'aria-haspopup="dialog"',
  );

  const text = render(widget('DateColumnWidget'), 'infinity');

  expect(text).not.toContain('aria-haspopup="dialog"');
  expect(inputValues(text)).toEqual(['infinity']);
});

test('DateTimeWidget says which time zone it shows', () => {
  const instant = '2027-01-01T00:00:00.123456+00:00';
  const withZone = render(
    widget('DateTimeWidget', { hasTimeZone: true }),
    instant,
  );

  expect(withZone).toContain('Europe/Oslo');
  expect(inputValues(withZone)[1]).toMatch(/^0?1:00:00/);

  const withoutZone = render(
    widget('DateTimeWidget', { hasTimeZone: false }),
    '2027-01-01T04:00:00',
  );

  expect(withoutZone).toContain('No time zone');
  expect(inputValues(withoutZone)[1]).toMatch(/^0?4:00:00/);

  const text = render(
    widget('DateTimeWidget', { hasTimeZone: true }),
    '-infinity',
  );

  expect(inputValues(text)).toEqual(['-infinity']);
});

test('JsonWidget and LongTextWidget have a textarea', () => {
  expect(render(widget('JsonWidget'), '{"a": 1}')).toMatch(
    /<textarea[^>]*>{&quot;a&quot;: 1}<\/textarea>/,
  );
  expect(render(widget('LongTextWidget'), 'a\nb')).toMatch(
    /<textarea[^>]*>a\nb<\/textarea>/,
  );
});

test('ChoiceWidget lists the choices, NULL, and a value that is no choice', () => {
  const options = (html: string) =>
    Array.from(
      html.matchAll(/<option([^>]*)>([^<]*)/g),
      ([, attributes, label]) =>
        `${label}${attributes.includes('disabled') ? ' (disabled)' : ''}${attributes.includes('selected') ? ' (selected)' : ''}`,
    );

  const choices = (nullable: boolean) => ({
    enum: ['a', 'b'],
    ...widget('ChoiceWidget', { nullable }),
  });

  expect(options(render(choices(true), null))).toEqual([
    'NULL (selected)',
    'a',
    'b',
  ]);
  expect(options(render(choices(false), 'b'))).toEqual([
    'Select… (disabled)',
    'a',
    'b (selected)',
  ]);
  expect(options(render(choices(false), 'old'))).toEqual([
    'Select… (disabled)',
    'old (selected)',
    'a',
    'b',
  ]);
});

test('isJson', () => {
  expect(isJson('{"a": [1, null]}')).toEqual(true);
  expect(isJson('null')).toEqual(true);
  expect(isJson("{'a': 1}")).toEqual(false);
  expect(isJson('[object Object]')).toEqual(false);
});

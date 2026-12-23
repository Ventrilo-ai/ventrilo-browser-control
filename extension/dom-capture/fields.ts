import {
  attributeOf,
  matchesSelector,
  ofElement,
  ofHTMLElement,
} from './element-members.ts';

const nonTextInputTypeNames = [
  'button',
  'checkbox',
  'color',
  'file',
  'hidden',
  'image',
  'radio',
  'range',
  'reset',
  'submit',
] as const;

const nonTextInputTypeSet: ReadonlySet<string> = new Set(nonTextInputTypeNames);

const nonTextInputTypes = nonTextInputTypeNames.map(
  (type) => `[type="${type}" i]`,
);

// HTML has no autocomplete token for bank account and routing numbers.
// Match explicit identifiers on controls, without guessing from their value.
const bankIdentifiers = [
  'iban',
  'bank-account-number',
  'bank_account_number',
  'bankAccountNumber',
  'routing-number',
  'routing_number',
  'routingNumber',
  'bank-routing-number',
  'bank_routing_number',
  'bankRoutingNumber',
].flatMap((name) => [`[name="${name}" i]`, `[id="${name}" i]`]);

const sensitive = [
  'input[type="password" i]',
  ...[
    'current-password',
    'new-password',
    'one-time-code',
    'cc-name',
    'cc-given-name',
    'cc-additional-name',
    'cc-family-name',
    'cc-number',
    'cc-exp',
    'cc-exp-month',
    'cc-exp-year',
    'cc-csc',
    'cc-type',
  ].map((token) => `[autocomplete~="${token}" i]`),
  `:is(input:not([type="search" i], ${nonTextInputTypes.join(', ')}), textarea):not([role~="searchbox" i]):is(${bankIdentifiers.join(', ')})`,
].join(', ');

export const fieldSelectors = {
  sensitive,
  // Mutable field contents are unsuitable as stable control names.
  omitValueFromLabel: [
    sensitive,
    `input:not(${nonTextInputTypes.join(', ')})`,
    'textarea',
    '[contenteditable=""]',
    '[contenteditable="true" i]',
    '[contenteditable="plaintext-only" i]',
    '[role~="textbox" i]',
    '[role~="searchbox" i]',
  ].join(', '),
} as const;

function isEditableForTextSecurity(
  element: Element,
  htmlElementType: typeof HTMLElement,
): boolean {
  const tag = ofElement(element, 'localName');
  if (tag === 'textarea') return true;
  if (tag === 'input') {
    const type =
      typeof HTMLInputElement === 'function' &&
      element instanceof HTMLInputElement
        ? element.type.toLowerCase()
        : (attributeOf(element, 'type') ?? 'text').trim().toLowerCase();
    return !nonTextInputTypeSet.has(type);
  }
  if (
    typeof htmlElementType === 'function' &&
    element instanceof htmlElementType &&
    ofHTMLElement(element, 'isContentEditable')
  )
    return true;
  const editableAttr = attributeOf(element, 'contenteditable');
  if (editableAttr === null) return false;
  const normalized = editableAttr.trim().toLowerCase();
  return (
    normalized === '' ||
    normalized === 'true' ||
    normalized === 'plaintext-only'
  );
}

/**
 * Whether an editable field (<input>, <textarea>, or contenteditable) is
 * visually masked via CSS `-webkit-text-security`. Skips `getComputedStyle`
 * entirely for non-editable elements so ordinary read-only spans pay no cost
 * and are not false-positively masked.
 */
export function isCssMaskedEditable(
  element: Element,
  style?: CSSStyleDeclaration,
  htmlElementType = globalThis.HTMLElement,
): boolean {
  if (!isEditableForTextSecurity(element, htmlElementType)) return false;
  const computed =
    style ??
    (typeof getComputedStyle === 'function' ? getComputedStyle(element) : null);
  if (computed === null) return false;
  const rawSecurity: unknown =
    typeof computed.getPropertyValue === 'function'
      ? computed.getPropertyValue('-webkit-text-security')
      : Reflect.get(computed, 'webkitTextSecurity');
  const security =
    typeof rawSecurity === 'string' ? rawSecurity.trim().toLowerCase() : '';
  return security !== '' && security !== 'none';
}

/** Whether an element requires sensitive-field masking or manual entry. */
export function isSensitiveField(
  element: Element,
  style?: CSSStyleDeclaration,
): boolean {
  return (
    matchesSelector(element, fieldSelectors.sensitive) ||
    isCssMaskedEditable(element, style)
  );
}

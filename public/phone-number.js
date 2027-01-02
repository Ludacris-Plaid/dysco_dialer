// Presentation-only destination-number handling. Keep a canonical E.164-style
// draft separate from its formatted display string. Never rewrite an explicit
// international code to +1 because it happens to contain ten digits.
export const DEFAULT_DESTINATION = '+1';
export function destinationDraft(value) {
  const text = String(value ?? '');
  const digits = text.replace(/\D/g, '');
  return digits || text.includes('+') ? '+' + digits : '';
}
export function formatDestination(value) {
  const draft = destinationDraft(value);
  if (!draft.startsWith('+1') || draft.length <= 2) return draft;
  const digits = draft.slice(2);
  return '+1 ' + [digits.slice(0, 3), digits.slice(3, 6), digits.slice(6, 10), digits.slice(10)].filter(Boolean).join('-');
}
export function appendDestinationDigit(value, digit) {
  const draft = destinationDraft(value);
  if (!/^\d$/.test(String(digit)) || draft.replace(/\D/g, '').length >= 15) return draft;
  return (draft || '+') + digit;
}
export function deleteDestinationDigit(value) {
  return destinationDraft(value).slice(0, -1);
}
export function isDestinationEmpty(value) {
  return ['', '+', DEFAULT_DESTINATION].includes(destinationDraft(value));
}
export function validDestinationNumber(value) {
  const draft = destinationDraft(value);
  // +1 is the NANP country code: require all ten national digits.
  if (draft.startsWith('+1')) return /^\+1\d{10}$/.test(draft);
  return /^\+[2-9]\d{6,14}$/.test(draft);
}
export function destinationCaret(display, significantCount) {
  if (significantCount <= 0) return 0;
  let count = 0;
  for (let i = 0; i < display.length; i++) {
    if (/[+\d]/.test(display[i]) && ++count === significantCount) return i + 1;
  }
  return display.length;
}
// Native text entry in Classic: preserve cursor position while separators are
// inserted. Deleting a formatting separator removes the adjacent digit instead.
export function editDestination(raw, caret, previous, inputType) {
  let draft = destinationDraft(raw);
  let significant = String(raw).slice(0, caret).replace(/[^+\d]/g, '').length;
  if (draft && !String(raw).includes('+')) significant++;
  const old = destinationDraft(previous);
  if (draft === old && inputType === 'deleteContentBackward' && significant > 0) {
    const index = significant - 1;
    draft = destinationDraft(old.slice(0, index) + old.slice(index + 1));
    significant = index;
  } else if (draft === old && inputType === 'deleteContentForward' && significant < old.length) {
    draft = destinationDraft(old.slice(0, significant) + old.slice(significant + 1));
  }
  const display = formatDestination(draft);
  return { draft, display, caret: destinationCaret(display, significant) };
}

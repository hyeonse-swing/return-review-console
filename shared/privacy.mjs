// Reject likely personal contact details and credentials before writing a draft or receipt.
export function privateMemo(value) {
  return /[^\s@]+@[^\s@]+\.[^\s@]+|(?:\+82[-. ]?0?1[016789]|01[016789])[-. ]?\d{3,4}[-. ]?\d{4}|\+\d{1,3}(?:[-. ()]?\d){8,14}|\b(?:Bearer\s+\S+|(?:password|token|authorization|cookie|api[_-]?key|secret)\s*[:=]\s*\S+)|https?:\/\/\S*[?#@]|(?:^|\D)\d{6}-?[1-4]\d{6}(?!\d)/i.test(value);
}

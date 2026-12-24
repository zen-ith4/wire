// scripts/tui/lib/html.mjs
//
// JSX-free rendering: htm tagged templates bound to a createElement that
// (a) resolves the ink primitives by name — htm does not resolve `<Box>` to
// the imported component the way JSX does, so without this every template
// would build host *strings* instead of ink elements — and
// (b) flattens children into varargs and drops whitespace-only strings: htm
// keeps newlines between multi-line tags as text nodes, and ink's reconciler
// throws on any raw string outside <Text> and warns on array children
// without keys.
//
// No element is ever cloned: htm calls this function for every nested tag,
// so each element is cleaned exactly once at creation and React's child
// validation state is left intact.
//
// App components (StatusPill, Confirm, screens) are interpolated
// (`<${StatusPill} .../>`); only the ink primitives below are name-resolved.
//
// No build step, no JSX pragma — every component imports `html` from here.

import React from 'react';
import htm from 'htm';
import { Box, Text, Static, Spacer, Newline, Transform } from 'ink';

const INTRINSICS = { Box, Text, Static, Spacer, Newline, Transform };

// Pull a nested children value (array / element / primitive) into a flat
// vararg list, dropping whitespace-only strings and holes.
function flattenChildren(value, out = []) {
  if (value === null || value === undefined || value === false) return out;
  if (Array.isArray(value)) {
    for (const child of value) flattenChildren(child, out);
    return out;
  }
  if (typeof value === 'string') {
    if (value.trim() !== '') out.push(value);
    return out;
  }
  out.push(value);
  return out;
}

function createElement(type, props, ...children) {
  const resolved = typeof type === 'string' ? (INTRINSICS[type] ?? type) : type;
  const all = flattenChildren([props?.children, children]);
  const cleanProps = props ? { ...props } : {};
  delete cleanProps.children;
  return React.createElement(resolved, cleanProps, ...all);
}

export const html = htm.bind(createElement);
export { React };
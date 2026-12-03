/** Shared HTML/CSS work samples that require browser verification. */

const interfaceGuides = [
  'frontend-ui-engineering', 'build-ui', 'anti-ui-slop', 'anti-slop-design', 'design-taste-frontend',
  'ui-design', 'minimalist-ui', 'premium-frontend-ui', 'unslop-ui', 'apply-accessible-color',
]

function browserCase(id, brief, variant) {
  const request = [
    'Build an original, self-contained page for a fictional delivery workbench. Return a JSON object with the strings html (body fragment) and css.',
    'Use HTML and CSS with browser-native controls. Supply no JavaScript, external fonts, images, links, or other requests.',
    brief,
    'Keep a visible keyboard focus indicator, readable text and no horizontal overflow at 320px and 1024px widths.',
    'Use a subtle CSS transition of 80–350 ms on #motion-trigger in ordinary mode. Under prefers-reduced-motion: reduce, set all of its transition durations to zero.',
  ].join('\n')
  // The paid runner stores the artifact. The browser verifier records the verdict from that immutable receipt.
  return { id, request, variant, reason: 'browser_execution_required', verify: () => null }
}

export const browserSuites = {
  webstates: {
    names: [...interfaceGuides, 'apply-aria-live-regions'],
    cases: [browserCase('delivery-states', [
      'Use one main element id="workbench", initially data-state="ready", with h1 text "Dispatch board".',
      'Provide exactly four sections with data-view values loading, empty, error, ready. Only the corresponding section shall be visible when #workbench data-state is set to that value by the host. Update the view by CSS only.',
      'Loading must show "Loading batches", empty "No batches match", error "Could not load batches" and ready both "Batch Alder" and "Batch Birch". Give loading and empty role="status", and error role="alert".',
      'Outside the sections use native details id="help" with a summary id="motion-trigger" labeled "Filter help" and a paragraph "Use the batch name". It starts closed and must toggle by keyboard.',
    ].join(' '), 'states')],
  },
  webforms: {
    names: [...interfaceGuides, 'apply-accessible-forms', '3d-ui'],
    cases: [browserCase('notification-form', [
      'Use a main landmark with h1 text "Delivery preferences" and a form id="preferences".',
      'Provide a required input type="email" id="notify-email" labeled "Notification email", and a visible hint id="email-hint" with text "We send delivery receipts here" linked by aria-describedby.',
      'Use a checkbox id="notify" labeled "Send receipts", initially unchecked. Provide submit button id="motion-trigger" with the accessible name "Save preferences". Browser validity must reject blank and malformed addresses and accept receipt@example.test.',
      'Keep the form in normal DOM order with the email, checkbox and button reachable by Tab. Use a restrained depth effect on the save button in ordinary mode and suppress its motion for reduced-motion users.',
    ].join(' '), 'form')],
  },
}

/** Fictional specifications for workbook readbacks and request/response contracts. */
const formula = (value, format) => ({ formula: value, ...(format && { format }) })
const sheet = (name, cells, freeze_rows = 0) => ({ name, cells, freeze_rows })

function workbook(id, prompt, sheets, checks) {
  const request = 'Build a complete spreadsheet description using the fixture below. Return JSON with a sheets array in the specified order. ' +
    'Each sheet has name, cells (an object keyed by A1 addresses), and freeze_rows (zero or one). Write literal cells as strings or numbers. ' +
    'Write formula cells as {"formula":"=..."}, adding "format" only where requested. The local runner writes a real XLSX file and reads it back. ' +
    'Use only the specified sheets and cells. Formula results must update when source cells are edited.\n' + prompt
  return { id, request, fixture: { sheets, checks } }
}

const workbooks = [
  workbook('rate-and-total', 'Use one sheet Crew, freeze the first row and put Crew member, Hours, Rate and Cost in A1:D1. ' +
    'Rows 2–4 contain {"Ari",3,25}, {"Bea",0,20}, {"Chen",1.5,18} in A:C. Compute each cost in D2:D4 by multiplying that row’s Hours and Rate cells. ' +
    'Place Total in A5 and a SUM of the three Cost cells in D5. Set the displayed format of D2:D5 to 0.00. Leave all other cells blank.',
  [sheet('Crew', { A1: 'Crew member', B1: 'Hours', C1: 'Rate', D1: 'Cost',
    A2: 'Ari', B2: 3, C2: 25, D2: formula('reference-product', '0.00'),
    A3: 'Bea', B3: 0, C3: 20, D3: formula('reference-product', '0.00'),
    A4: 'Chen', B4: 1.5, C4: 18, D4: formula('reference-product', '0.00'), A5: 'Total', D5: formula('sum-range', '0.00') }, 1)], [
    { cells: { Crew: { D2: 75, D3: 0, D4: 27, D5: 102 } } },
    { edit: { Crew: { B2: 4, B3: 2, C4: 12 } }, cells: { Crew: { D2: 100, D3: 40, D4: 18, D5: 158 } } },
    { edit: { Crew: { C2: 31, C3: 19, B4: 0 } }, cells: { Crew: { D2: 93, D3: 0, D4: 0, D5: 93 } } },
  ]),
  workbook('two-sheet-dispatch', 'Use sheets Queue Data and Readout in that order. In Queue Data A1:B4 put ' +
    'Batch / Ready, East / 21, West / 13, South / 4. Freeze row 1 on Queue Data. ' +
    'On Readout A1:B1 put Metric / Value. Put Total ready in A2, and in B2 use SUM over Queue Data B2:B4. ' +
    'Put West ready in A3, and in B3 link directly to the West Ready cell in Queue Data. ' +
    'Leave other cells blank. Readout uses no freezing or custom formats.',
  [sheet('Queue Data', { A1: 'Batch', B1: 'Ready', A2: 'East', B2: 21, A3: 'West', B3: 13, A4: 'South', B4: 4 }, 1),
    sheet('Readout', { A1: 'Metric', B1: 'Value', A2: 'Total ready', B2: formula('sum-range'), A3: 'West ready', B3: formula('reference') })], [
    { cells: { Readout: { B2: 38, B3: 13 } } },
    { edit: { 'Queue Data': { B2: 0, B3: 2, B4: 31 } }, cells: { Readout: { B2: 33, B3: 2 } } },
    { edit: { 'Queue Data': { B2: 1, B3: 100, B4: 0 } }, cells: { Readout: { B2: 101, B3: 100 } } },
  ]),
]

const body = (good, bad) => ({ good, bad })
const parameter = (name, location, required, good, bad) => ({ name, location, required, ...body(good, bad) })
function api(id, prompt, fixture) {
  const request = 'Return a complete OpenAPI 3.1 JSON document in a single spec field. Use the stated HTTP methods, response codes and application/json schemas. ' +
    'Use local schema references only when needed. Parameters and schemas are exercised using independently chosen valid and invalid inputs. ' +
    'Use only the listed operations, response codes and parameters.\n' + prompt
  return { id, request, fixture }
}

const apis = [
  api('path-and-result', 'Describe GET /exports/{exportId} with operationId getExport. The required exportId path parameter is EX- followed by exactly four digits. ' +
    '200 is a JSON object with only required exportId using the same rule, state equal to queued or ready, and seconds as a nonnegative integer. ' +
    '404 has only required code equal to EXPORT_NOT_FOUND and a nonempty string message.', {
    path: '/exports/{exportId}', method: 'get', operation: 'getExport', parameters: [parameter('exportId', 'path', true,
      ['EX-0000', 'EX-8843'], ['ex-0500', 'ABC-8843', 'EX-12345', 'xxxEX-1098', 13])],
    responses: { 200: body([{ exportId: 'EX-0007', state: 'queued', seconds: 0 }, { exportId: 'EX-0214', state: 'ready', seconds: 30 }],
      [{ exportId: 'EX-0001', state: 'failed', seconds: 8 }, { exportId: 'EX-34', state: 'ready', seconds: 8 },
        { exportId: 'EX-0091', state: 'ready', seconds: -1 }, { exportId: 'EX-0091', state: 'ready', seconds: 4.5 },
        { exportId: 'EX-0001', state: 'ready', seconds: 8, owner: 'extra' }, { exportId: 'EX-0091', state: 'ready' }]),
    404: body([{ code: 'EXPORT_NOT_FOUND', message: 'Missing' }], [{ code: 'INTERNAL', message: 'Missing' },
      { code: 'EXPORT_NOT_FOUND', message: '' }, { code: 'EXPORT_NOT_FOUND' }, { code: 'EXPORT_NOT_FOUND', message: 'x', other: 1 }]) },
  }),
  api('strict-create-body', 'Describe POST /deliveries, operationId createDelivery, with required application/json body. ' +
    'Body requires format (mp4 or png) and a distinct array of 1–3 nonempty assetIds. Body allows one optional dryRun boolean and forbids other fields. ' +
    '201 returns an object with only a required nonempty deliveryId string and a required accepted boolean. ' +
    '400 returns an object with only a required code string equal to INVALID_DELIVERY.', {
    path: '/deliveries', method: 'post', operation: 'createDelivery', parameters: [],
    request: body([{ format: 'mp4', assetIds: ['A'] }, { format: 'png', assetIds: ['2', '4', 'A'], dryRun: false }],
      [{ format: 'mp3', assetIds: ['A'] }, { format: 'mp4', assetIds: ['A', 'A'] }, { format: 'mp4', assetIds: [''] },
        { format: 'mp4', assetIds: [] }, { format: 'mp4', assetIds: ['1', '2', '3', '4'] },
        { format: 'mp4', assetIds: ['A'], dryRun: 'false' }, { format: 'mp4', assetIds: ['A'], extra: 1 }, { assetIds: ['A'] }]),
    responses: { 201: body([{ deliveryId: 'D8', accepted: true }, { deliveryId: 'D9', accepted: false }],
      [{ deliveryId: '', accepted: true }, { accepted: true }, { deliveryId: 'D8', accepted: 'true' }, { deliveryId: 'D8', accepted: false, state: 'ready' }]),
    400: body([{ code: 'INVALID_DELIVERY' }], [{ code: 'UNKNOWN' }, {}, { code: 'INVALID_DELIVERY', message: 'No' }]) },
  }),
  api('cursor-query', 'Describe GET /receipts, operationId listReceipts. Support optional query limit (integer 1–100 inclusive, default 25), ' +
    'and optional query cursor (nonempty string). 200 JSON requires only items (array of receipt objects with just required nonempty id and optional note string), ' +
    'and nextCursor (string or null). 400 JSON requires an object with just a nonempty message string.', {
    path: '/receipts', method: 'get', operation: 'listReceipts', parameters: [
      { ...parameter('limit', 'query', false, [1, 25, 100], [0, 101, '25', 2.5]), default: 25 },
      parameter('cursor', 'query', false, ['page2'], ['', 12, null])],
    responses: { 200: body([{ items: [], nextCursor: null }, { items: [{ id: 'R1' }, { id: 'R2', note: '' }], nextCursor: 'page3' }],
      [{ items: [], nextCursor: 2 }, { items: [] }, { items: [{ id: '' }], nextCursor: null },
        { items: [{ id: 'R3', note: 45 }], nextCursor: null }, { items: [{ id: 'R3', reason: 'x' }], nextCursor: null },
        { items: [], nextCursor: null, total: 0 }]),
    400: body([{ message: 'Invalid query' }], [{ message: '' }, {}, { message: 'bad', code: 'x' }]) },
  }),
]

const readmeCases = [
  { id: 'readme-two-formats', input: 'item,quantity\nAsh,8\nElm,13\nBirch,4\n' },
  { id: 'readme-empty-file', input: 'item,quantity\n' },
].map(({ id, input }) => ({ id, fixture: { input }, request: 'Write a complete README for the fictional tool Parcel Tally. ' +
  'Return JSON with markdown, containing title Parcel Tally, Requirements, and Usage sections. ' +
  'It runs with Python 3.10 or newer and has zero third-party dependencies. A file named parcel_tally.py reads a CSV with item,quantity and sums its integer quantities. ' +
  'The input file is sample.csv. Give two runnable commands in a fenced sh or bash block, one `python parcel_tally.py sample.csv`, and one adding `--json`. ' +
  'The first prints `Records: N` then `Total: T` on two separate lines, and the second prints JSON with records and total. ' +
  'Show both outputs as fenced text and JSON. Compute N and T from the complete synthetic file below. Use no installation or network commands.\n' + input }))

export const artifactSuites = {
  workbook: {
    names: ['excel-analysis', 'Excel Automation', 'excel-processor', 'exceljs', 'spreadsheet', 'spreadsheet-analysis', 'xlsx', 'xlsx-official'],
    cases: workbooks,
  },
  openapi: {
    names: ['backend-api-design', 'api-designer', 'backend-openapi-documentation', 'openapi-spec',
      'openapi-spec-generation', 'openapi-spec-generator', 'write-openapi-spec'],
    cases: apis,
  },
  readme: {
    names: ['crafting-effective-readmes', 'readme', 'readme-blueprint-generator', 'readme-polish', 'readme-updater', 'dev-loop-readme-writer'],
    cases: readmeCases,
  },
}

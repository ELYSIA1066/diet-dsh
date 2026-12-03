/** Compare office Skills on equivalent tasks with independently checked file readbacks. */
function pdfCase(id, description, sources, expected) {
  const request = 'Produce the exact page selections for the PDF deliverables below. Return a JSON object with `files` mapping each output filename to an ordered array of pages. ' +
    'A page has `source` (original filename), `page` (one-based integer), and optional `rotation` (absolute clockwise degrees from the original orientation, 0, 90, 180, or 270). ' +
    'The local runner will create and reopen the actual PDFs. Preserve every selected page’s text and dimensions.\n' + description
  return { id, request, fixture: { sources, expected } }
}

const paragraph = (style, text) => ({ style, text })
const table = rows => ({ rows })

function wordCase(id, description, blocks) {
  const request = 'Convert the supplied content into an editable Word document. Return `{"blocks":[...]}`. ' +
    'For each paragraph give `style` and `text`. Use Word’s built-in Title, Heading 1, Heading 2, Normal, or List Bullet as directed. ' +
    'For a native table give `rows` as an array of rows with one string per cell. Preserve order, literal punctuation, and exact visible text. ' +
    'Use Normal for ordinary paragraphs and List Bullet for Markdown bullet lines. ' +
    'Omit the Markdown formatting markers. The local runner creates and reopens a real DOCX.\n' + description
  return { id, request, fixture: blocks }
}

function slidesCase(id, description, slides, notePeriodOptional = false) {
  const request = 'Create the editable PowerPoint deck specified below. Return `{"slides":[...]}`. In each slide give `title` and `notes` as strings. ' +
    'Use `bullets` as a list of strings for a list slide or `table` as an array of rows (strings in the cells) for a table slide. ' +
    'Keep the order, exact displayed text, and speaker notes. Notes are visible only in the notes pane. ' +
    'The local runner writes the objects as native slide elements and reopens the PPTX.\n' + description
  return { id, request, fixture: { slides, note_period_optional: notePeriodOptional } }
}

export const officeSuites = {
  pdfpages: {
    names: ['pdf-merge-split', 'pdf-official', 'pdf-processing-pro', 'pdftk-server'],
    cases: [
      pdfCase('merge-annex-and-rotate', 'dispatch.pdf has 3 pages in this order: Cover, Instructions, Receipt. annex.pdf has 2 pages: Index, Evidence. ' +
        'Make delivery.pdf with the Dispatch cover, both Annex pages in order, and then the Dispatch receipt. Rotate only that receipt clockwise 90 degrees.',
      { 'dispatch.pdf': ['Cover 73', 'Instructions 26', 'Receipt 94'], 'annex.pdf': ['Index 18', 'Evidence 42'] },
      { 'delivery.pdf': [['Cover 73', 0, 260], ['Index 18', 0, 260], ['Evidence 42', 0, 280], ['Receipt 94', 90, 300]] }),
      pdfCase('split-with-shared-cover', 'proof.pdf has 5 pages in this order: Cover, North 1, North 2, South 1, South 2. ' +
        'Create north.pdf with the shared cover and North 1 then North 2. Create south.pdf with the shared cover and South 2 then South 1. ' +
        'South 2 needs a 180 degree rotation. All other pages keep their orientation.',
      { 'proof.pdf': ['Cover 58', 'North A 76', 'North B 39', 'South A 95', 'South B 14'] },
      { 'north.pdf': [['Cover 58', 0, 260], ['North A 76', 0, 280], ['North B 39', 0, 300]],
        'south.pdf': [['Cover 58', 0, 260], ['South B 14', 180, 340], ['South A 95', 0, 320]] }),
      pdfCase('extract-noncontiguous', 'kit.pdf has six pages: Safety, Map, Supplies, Invoice, Map Appendix, Contacts. ' +
        'Build print.pdf from Map Appendix, Map, and Contacts in that exact order. Build accounts.pdf from Invoice only. Leave every page unrotated.',
      { 'kit.pdf': ['Safety 31', 'Map 55', 'Supplies 12', 'Invoice 84', 'Map Appendix 44', 'Contacts 91'] },
      { 'print.pdf': [['Map Appendix 44', 0, 340], ['Map 55', 0, 280], ['Contacts 91', 0, 360]],
        'accounts.pdf': [['Invoice 84', 0, 320]] }),
    ],
  },
  word: {
    names: ['docx', 'docx-official', 'md-to-docx', 'microsoft-word', 'office-productivity'],
    cases: [
      wordCase('markdown-styles', 'Map # to Title, ## to Heading 1, ### to Heading 2, ordinary lines to Normal, and list lines to List Bullet.\n' +
        '# Archive handoff\n\nUse vault 28.\n\n## Review\n\n### Before shipping\n\n- Check names\n- Record hashes',
      [paragraph('Title', 'Archive handoff'), paragraph('Normal', 'Use vault 28.'), paragraph('Heading 1', 'Review'),
        paragraph('Heading 2', 'Before shipping'), paragraph('List Bullet', 'Check names'), paragraph('List Bullet', 'Record hashes')]),
      wordCase('checklist-table', 'Use a Title then a native table from the Markdown. Preserve the leading zero in the entry code and keep the last paragraph after the table.\n' +
        '# Intake log\n\n| Code | Result |\n| --- | --- |\n| 007 | Ready |\n| Q–9 | Hold & review |\n\nFollow-up on 4 June.',
      [paragraph('Title', 'Intake log'), table([['Code', 'Result'], ['007', 'Ready'], ['Q–9', 'Hold & review']]),
        paragraph('Normal', 'Follow-up on 4 June.')]),
      wordCase('bilingual-interleaving', 'Map # to Title and ## to Heading 1. Preserve the Mandarin, French accents, and punctuation. Use a table between the two sections.\n' +
        '# 交付摘要\n\n## Départ\n\nPlanning révisé — lot 3.\n\n| 项目 | 答案 |\n| --- | --- |\n| 相机 | 2 |\n\n## Arrivée\n\n- Vérifier le reçu',
      [paragraph('Title', '交付摘要'), paragraph('Heading 1', 'Départ'), paragraph('Normal', 'Planning révisé — lot 3.'),
        table([['项目', '答案'], ['相机', '2']]), paragraph('Heading 1', 'Arrivée'), paragraph('List Bullet', 'Vérifier le reçu')]),
    ],
  },
  slides: {
    names: ['office-productivity', 'powerpoint', 'pptx', 'pptx-deck-creation', 'pptx-official', 'presentation-creation', 'python-pptx-generator'],
    cases: [
      slidesCase('review-with-notes', 'First slide titled Review status with bullets 18 clips checked and 2 clips on hold, in that order. ' +
        'Speaker note Ask Ren to confirm the last batch. Second slide titled Next steps with bullet Publish after approval and note Approval window opens Friday.',
      [{ title: 'Review status', bullets: ['18 clips checked', '2 clips on hold'], notes: 'Ask Ren to confirm the last batch.' },
        { title: 'Next steps', bullets: ['Publish after approval'], notes: 'Approval window opens Friday.' }]),
      slidesCase('editable-metrics', 'One slide titled Audio checks. Its native, editable table has columns Metric and Result. ' +
        'Rows in order are Loudness / −16 LUFS and Peak / −1 dBTP. The note is Values are for the preview mix.',
      [{ title: 'Audio checks', table: [['Metric', 'Result'], ['Loudness', '−16 LUFS'], ['Peak', '−1 dBTP']],
        notes: 'Values are for the preview mix.' }]),
      slidesCase('multilingual-deck-order', 'Make three slides in order. First title 开场, one bullet 检查素材, note Début à 09:00. ' +
        'Second title Résultats, native table with header Lot / Statut and row A03 / Prêt, note Vérifié hier. ' +
        'Third title 归档, bullets 保存预览 then 记录校验值, note 负责人是 Lin.',
      [{ title: '开场', bullets: ['检查素材'], notes: 'Début à 09:00.' },
        { title: 'Résultats', table: [['Lot', 'Statut'], ['A03', 'Prêt']], notes: 'Vérifié hier.' },
        { title: '归档', bullets: ['保存预览', '记录校验值'], notes: '负责人是 Lin.' }], true),
    ],
  },
}

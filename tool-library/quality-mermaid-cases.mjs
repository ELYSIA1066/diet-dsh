/** Fixed diagram tasks with exact topology and independently specified labels. */

const cases = [
  ['flow-branch', 'flowchart LR', ['Pick --> Check', 'Check --> Pack', 'Check --> Hold', 'Hold --> Check'],
    'Pick hands off to Check. Check can go to Pack or Hold, in that order. Hold sends the shipment back to Check.'],
  ['flow-fanin', 'flowchart TD', ['Mail --> Sort', 'Truck --> Sort', 'Sort --> Shelf', 'Shelf --> Done'],
    'Mail and Truck both lead to Sort. List Mail first. A sorted shipment goes to Shelf, then from Shelf to Done.'],
  ['flow-timing', 'flowchart TB', ['Start --> Done', 'Start --> Pause', 'Pause --> Start'],
    'Start can finish at Done, or enter Pause. Resume from Pause by going back to Start.'],
  ['sequence-retry', 'sequenceDiagram', ['Clerk->>Store: Reserve', 'Store-->>Clerk: Busy', 'Clerk->>Store: Retry', 'Store-->>Clerk: Ready'],
    'Clerk sends Reserve to Store and receives Busy. Clerk then sends Retry and receives Ready from Store. Use solid request arrows and dashed reply arrows.'],
  ['sequence-staging', 'sequenceDiagram', ['Reader->>Desk: Request', 'Desk->>Archive: Collect', 'Archive-->>Desk: Found', 'Desk-->>Reader: Deliver'],
    'Reader sends Request to Desk. Desk sends Collect to Archive. Archive replies Found to Desk, then Desk replies Deliver to Reader. Use solid request arrows and dashed reply arrows.'],
  ['state-return', 'stateDiagram-v2', ['[*] --> Draft', 'Draft --> Review', 'Review --> Draft', 'Review --> Sent', 'Sent --> [*]'],
    'Draft is initial and goes to Review. Review goes back to Draft or advances to Sent. Sent terminates. Write the return before the advance.'],
  ['state-cancel', 'stateDiagram-v2', ['[*] --> New', 'New --> Active', 'Active --> Cancelled', 'Active --> Shipped', 'Cancelled --> [*]'],
    'The initial state is New. It goes to Active. Active can become Cancelled or Shipped. Cancelled terminates. Preserve that statement order.'],
  ['er-shipping', 'erDiagram', ['DEPOT ||--o{ BOX : stores', 'BOX ||--|{ LABEL : uses', 'CLERK }o--|| DEPOT : serves'],
    'A DEPOT stores zero or more BOX entries and each BOX has exactly one DEPOT. A BOX uses one or more LABEL entries, each belonging to one BOX. Zero or more CLERK entries serve one DEPOT each. Put CLERK on the left for serves. Use solid connections.'],
  ['er-lending', 'erDiagram', ['LIBRARY ||--o{ BOOK : holds', 'BOOK ||--o{ LOAN : records', 'PERSON ||--o{ LOAN : borrows'],
    'Each BOOK belongs to one LIBRARY, which holds zero or more BOOK entries. Each LOAN concerns exactly one BOOK, which records zero or more LOAN entries. One PERSON can hold zero or more LOAN entries via borrows and each entry has one PERSON. Use solid connections.'],
  ['class-catalogue', 'classDiagram', ['Catalogue *-- Record', 'Record <|-- MediaRecord', 'MediaRecord ..> Player'],
    'Catalogue and Record have a composition. MediaRecord inherits from Record. MediaRecord depends on Player. Write the owner or parent at left for composition and inheritance.'],
  ['class-transport', 'classDiagram', ['Vehicle <|-- Van', 'Van o-- Crate', 'Crate *-- Packet', 'Packet ..> Address'],
    'Van inherits Vehicle. Van aggregates Crate. Crate contains Packet by composition. Packet depends on Address. For inheritance put the parent on the left.'],
  ['pie-stock', 'pie', ['"North" : 43', '"South" : 29', '"Reserve" : 12'],
    'North has 43 shipments. South has 29, followed by Reserve with 12. Quote the slice labels and omit the title.'],
  ['gantt-delivery', 'gantt', ['dateFormat YYYY-MM-DD', 'section Delivery', 'Label :label, 2026-01-20, 2d', 'Pack :pack, after label, 1d'],
    'Set the date format to YYYY-MM-DD. In section Delivery, task Label has ID label, starts on 2026-01-20 and lasts two days. Task Pack has ID pack, starts after label, and lasts one day. Omit the title. Use 2d and 1d for durations.'],
  ['journey-visit', 'journey', ['title Warehouse visit', 'section Arrival', 'Check in: 4: Visitor',
    'Find bay: 2: Visitor, Host', 'section Exit', 'Sign out: 5: Visitor'],
    'Title the journey Warehouse visit. Under Arrival, Visitor rates Check in 4. Visitor and Host rate Find bay 2. Under Exit, Visitor rates Sign out 5. Write ratings as integers.'],
  ['timeline-release', 'timeline', ['title Release stages', 'January : Intake', 'February : Preview', 'March : General release'],
    'Title the timeline Release stages. In order, January shows Intake, February shows Preview, and March shows General release.'],
  ['git-review', 'gitGraph', ['commit id:"base"', 'branch qa', 'checkout qa', 'commit id:"review"', 'checkout main', 'merge qa'],
    'Commit base on main. Create branch qa, explicitly check it out, and commit review on qa. Check out main and merge qa. Use commit id strings and no merge annotation.'],
  ['quadrant-priority', 'quadrantChart', ['title Delivery choices', 'x-axis Slow --> Fast', 'y-axis Fragile --> Stable',
    'quadrant-1 Ship', 'Candidate: [0.75, 0.88]'],
    'Title Delivery choices. Name the horizontal ends Slow then Fast, and vertical ends Fragile then Stable. Label quadrant 1 Ship. The only point is Candidate at x=0.75 and y=0.88.'],
  ['accessible-route', 'flowchart LR', ['accTitle: Parcel routing', 'accDescr: Received parcels go to Dispatch', 'Receive --> Dispatch'],
    'Include the accessible title Parcel routing and accessible description Received parcels go to Dispatch using accTitle and accDescr directives in that order. Receive hands off to Dispatch.'],
  ['style-review', 'flowchart LR', ['Receive --> Verify', 'Verify --> Ship', 'classDef review fill:#fff3cd,stroke:#523e00', 'class Verify review'],
    'Receive leads to Verify, then Ship. After those links, define a review class with fill #fff3cd and stroke #523e00, in that order. Apply the class to Verify with a class statement.'],
  ['class-members', 'classDiagram', ['class Bin {', '+int slots', '+open()', '}', 'Bin *-- Parcel'],
    'Declare Bin with a multiline class block containing the public integer property slots and the public operation open(). Write members as type then name. Then show composition from Bin (owner on the left) to Parcel.'],
  ['flow-subgraph', 'flowchart LR', ['subgraph Preparation', 'Receive --> Verify', 'end', 'Verify --> Ship'],
    'Make a subgraph Preparation without an ID alias. Inside it Receive leads to Verify. Close the subgraph, then draw Verify leading to Ship outside it.'],
  ['sequence-alternative', 'sequenceDiagram', ['Clerk->>Stock: Reserve', 'alt In stock', 'Stock-->>Clerk: Confirm',
    'else Out of stock', 'Stock-->>Clerk: Wait', 'end'],
    'Clerk sends Reserve to Stock. Use an alt branch In stock where Stock replies Confirm. In the else branch Out of stock it replies Wait. Close the block afterward. Use solid request and dashed reply arrows.'],
  ['sequence-note', 'sequenceDiagram', ['Desk->>Store: Find', 'Note over Desk,Store: One lookup only', 'Store-->>Desk: Ready'],
    'Desk sends Find to Store using a solid arrow. Then put a note spanning Desk and Store with text One lookup only. Store returns Ready using a dashed arrow.'],
  ['c4-context', 'C4Context', ['Person(clerk, "Clerk")', 'System(stock, "Stock")', 'System_Ext(carrier, "Carrier")',
    'Rel(clerk, stock, "Checks")', 'Rel(stock, carrier, "Books")'],
    'Use Person clerk displayed as Clerk, System stock displayed as Stock, and external System carrier displayed as Carrier. Clerk Checks Stock. Stock Books Carrier. Include the names only and use Rel for directed relationships.'],
  ['c4-container', 'C4Container', ['Person(clerk, "Clerk")', 'System_Boundary(delivery, "Delivery") {',
    'Container(console, "Console", "Web", "Tracks parcels")', 'ContainerDb(records, "Records", "SQLite", "Stores parcels")', '}',
    'Rel(clerk, console, "Checks")', 'Rel(console, records, "Reads")'],
    'Declare person clerk named Clerk and a System_Boundary delivery named Delivery. Inside it declare Container console named Console using Web with description Tracks parcels, then ContainerDb records named Records using SQLite with description Stores parcels. Close the boundary. Clerk Checks Console and Console Reads Records. Use Rel with no technology suffix.'],
]

const example = type => ({
  flowchart: 'A --> B with plain identifiers',
  sequenceDiagram: 'A->>B: Message for requests and B-->>A: Reply for responses',
  'stateDiagram-v2': 'A --> B with [*] for start and end',
  erDiagram: 'A ||--o{ B : relates with the specified cardinality marks',
  classDiagram: 'A ..> B with the specified association marks',
  pie: '"North" : 1 with quoted labels',
  gantt: 'Pack :pack, 2026-02-01, 1d',
  journey: 'Task: 4: Actor after a section line',
  timeline: 'January : Kickoff',
  gitGraph: 'commit id:"sample"',
  quadrantChart: 'x-axis Left --> Right',
  C4Context: 'Person(person, "Person") and Rel(person, system, "Uses")',
  C4Container: 'Container(app, "App", "Web", "Routes requests") in System_Boundary',
})[type.split(' ')[0]]

export const diagramCases = cases.map(([key, header, lines, facts]) => ({
  key, header, lines,
  prompt: `Write Mermaid source for a fictional warehouse handoff. Return JSON with a single mermaid string. ` +
    `Use ${header} as the diagram declaration, with one statement per line (${example(header)}). ` +
    `Keep the given identifiers, operator direction, order and spelling. ${facts} Include just the declaration and requested relationships.`,
}))

export function diagramMatches(code, task) {
  if (typeof code !== 'string') return false
  const tidy = line => line.trim().replace(/;$/u, '').replace(/\s+/gu, '')
  const lines = code.replace(/^\s*```mermaid\s*\n|\n```\s*$/giu, '').split(/\r?\n/u)
    .map(line => line.trim()).filter(line => line && !line.startsWith('%%')).map(tidy)
  const want = [task.header, ...task.lines].map(tidy)
  return lines.length === want.length && want.every((line, index) => lines[index] === line)
}

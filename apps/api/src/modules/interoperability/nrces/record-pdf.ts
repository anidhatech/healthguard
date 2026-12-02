import PDFDocument from 'pdfkit';
import type { RecordContext } from './document.js';
import type { LabResultLine } from './diagnostic-report.js';
import type { ImmunizationLine } from './immunization.js';
import type { ConsultationContent } from './op-consultation.js';
import type { PrescriptionLine } from './prescription.js';

/**
 * The same record as a page a person can read: a PDF made from exactly what
 * the structured record holds, to travel inside it. Nothing is on the page
 * that is not in the record, and the page carries no signature.
 *
 * The page is set in the PDF's own Latin font, which has no Devanagari or
 * Telugu. A page that dropped or garbled a name would be a wrong record, so
 * when any text cannot be written in that font no PDF is made at all and the
 * record goes out structured only.
 */

/** One entry under a heading: its first line stands out, the rest follow it. */
export type PdfItem = (string | null | undefined)[];
export interface PdfBlock {
  heading: string;
  items: PdfItem[];
  /** For running text, such as the notes: no line of it stands out. */
  plain?: boolean;
}
export interface RecordPdfInput {
  title: string;
  context: RecordContext;
  /** When the record was closed. It is the PDF's date, so the same record gives the same file. */
  at: Date;
  blocks: PdfBlock[];
}

/** Signs the font lacks whose meaning survives being spelled out. Nothing else is rewritten. */
const SPELLED: [RegExp, string][] = [
  [/≥/g, '>='],
  [/≤/g, '<='],
  [/→/g, '->'],
  [/[\t\u2009\u202f]/g, ' '],
  [/\r\n?/g, '\n'],
];
const spell = (text: string) =>
  SPELLED.reduce((value, [sign, words]) => value.replace(sign, words), text.normalize('NFC'));

/** What the standard PDF fonts can write: Latin-1 and the few typographic marks beside it. */
const WRITABLE = /^[\n\x20-\x7e\xa0-\xff–—‘’“”•…]*$/;
export const pdfCanWrite = (text: string) => WRITABLE.test(spell(text));

const DAY = new Intl.DateTimeFormat('en-IN', {
  timeZone: 'Asia/Kolkata',
  day: 'numeric',
  month: 'short',
  year: 'numeric',
});
const day = (date: Date) => DAY.format(date);
const words = (value: string) => value.toLowerCase().replace(/_/g, ' ');
const SEX: Record<string, string> = { MALE: 'Male', FEMALE: 'Female', OTHER: 'Other' };

/**
 * Renders the page. Returns the file as base64, or `null` when some text of
 * the record cannot be written in the font.
 */
export async function renderRecordPdf(input: RecordPdfInput): Promise<string | null> {
  const { context, at } = input;
  const { facility, patient, clinician } = context;
  const head: PdfItem = [
    patient.displayName,
    [SEX[patient.sex], patient.dateOfBirth ? `born ${day(patient.dateOfBirth)}` : null]
      .filter(Boolean)
      .join(', ') || null,
    `Record number: ${patient.mrn}`,
    patient.abhaAddress ? `ABHA address: ${patient.abhaAddress}` : null,
    patient.abhaNumber ? `ABHA number: ${patient.abhaNumber}` : null,
  ];
  const by: PdfItem = [
    clinician.displayName,
    clinician.registrationNumber ? `Registration number: ${clinician.registrationNumber}` : null,
  ];
  const blocks = [
    { heading: 'Patient', items: [head] },
    { heading: 'Clinician', items: [by] },
    ...input.blocks,
  ]
    .map((block: PdfBlock) => ({
      heading: block.heading,
      plain: block.plain === true,
      items: block.items
        .map((item) => item.filter((line): line is string => Boolean(line?.trim())).map(spell))
        .filter((item) => item.length > 0),
    }))
    .filter((block) => block.items.length > 0);
  const facilityLine = facility.hfrId ? `Facility id: ${facility.hfrId}` : null;
  const everything = [
    input.title,
    facility.name,
    facilityLine ?? '',
    ...blocks.flatMap((block) => [block.heading, ...block.items.flat()]),
  ];
  if (!everything.every(pdfCanWrite)) return null;

  const doc = new PDFDocument({
    size: 'A4',
    margin: 56,
    lang: 'en-IN',
    info: {
      Title: `${input.title}, ${day(at)}`,
      Author: spell(facility.name),
      CreationDate: at,
      ModDate: at,
    },
  });
  const chunks: Buffer[] = [];
  const done = new Promise<Buffer>((resolve, reject) => {
    doc.on('data', (chunk: Buffer) => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
  });

  doc.font('Helvetica-Bold').fontSize(13).text(spell(facility.name));
  if (facilityLine) doc.font('Helvetica').fontSize(9).fillColor('#555555').text(facilityLine);
  doc.moveDown(0.8).fillColor('#000000').font('Helvetica-Bold').fontSize(17).text(input.title);
  doc
    .font('Helvetica')
    .fontSize(10)
    .fillColor('#555555')
    .text(`Date: ${day(at)}`);
  doc.fillColor('#000000');

  for (const block of blocks) {
    doc.moveDown(1).font('Helvetica-Bold').fontSize(11).text(block.heading);
    const y = doc.y + 2;
    doc
      .moveTo(doc.page.margins.left, y)
      .lineTo(doc.page.width - doc.page.margins.right, y)
      .lineWidth(0.5)
      .strokeColor('#999999')
      .stroke();
    doc.moveDown(0.4);
    block.items.forEach((item, index) => {
      if (index > 0) doc.moveDown(0.5);
      const [first, ...rest] = item;
      doc
        .font(block.plain ? 'Helvetica' : 'Helvetica-Bold')
        .fontSize(10)
        .text(first ?? '');
      doc.font('Helvetica').fontSize(10);
      for (const line of rest) doc.text(line);
    });
  }

  doc
    .moveDown(2)
    .font('Helvetica')
    .fontSize(8)
    .fillColor('#555555')
    .text(
      'This page was produced from the structured health record it travels with. It carries no signature.',
    );
  doc.end();
  return (await done).toString('base64');
}

const medicineItem = (line: PrescriptionLine): PdfItem => [
  line.medicine.text,
  line.dosageText,
  `Route: ${words(line.route)}`,
  `From ${day(line.startDate)}${line.durationDays ? `, for ${line.durationDays} days` : ''}`,
  line.asNeeded ? 'Only when needed' : null,
  line.indication ? `For: ${line.indication}` : null,
  line.specialInstructions,
  line.status === 'ACTIVE' ? null : `Status: ${words(line.status)}`,
];

export function prescriptionPdf(context: RecordContext, lines: PrescriptionLine[], at: Date) {
  return renderRecordPdf({
    title: 'Prescription',
    context,
    at,
    blocks: [{ heading: 'Medicines', items: lines.map(medicineItem) }],
  });
}

export function consultationPdf(context: RecordContext, content: ConsultationContent) {
  return renderRecordPdf({
    title: 'Consultation report',
    context,
    at: content.at,
    blocks: [
      { heading: 'Reason for the visit', items: [[content.reasonForVisit]], plain: true },
      { heading: 'Notes', items: [[content.clinicalNotes]], plain: true },
      {
        heading: 'Allergies',
        items: content.allergies.map((row) => [
          row.substance,
          `${words(row.type)}, ${words(row.category)}; ${words(row.clinicalStatus)}, ${words(row.verification)}`,
          row.reaction
            ? `Reaction: ${row.reaction}${row.severity ? ` (${words(row.severity)})` : ''}`
            : null,
          row.criticality ? `Criticality: ${words(row.criticality)}` : null,
          row.onsetDate ? `Since ${day(row.onsetDate)}` : null,
        ]),
      },
      {
        heading: 'Conditions',
        items: content.conditions.map((row) => [
          row.display,
          `${words(row.clinicalStatus)}, ${words(row.verification)}`,
          row.onsetDate ? `Since ${day(row.onsetDate)}` : null,
          row.abatementDate && row.clinicalStatus !== 'ACTIVE'
            ? `Until ${day(row.abatementDate)}`
            : null,
          row.note,
        ]),
      },
      { heading: 'Medicines', items: content.medicines.map(medicineItem) },
      {
        heading: 'Procedures',
        items: content.procedures.map((row) => [
          `${row.display}${row.status === 'NOT_DONE' ? ' (not done)' : ''}`,
          row.performedOn ? `Date: ${day(row.performedOn)}` : null,
          row.outcome ? `Outcome: ${row.outcome}` : null,
          row.note,
        ]),
      },
    ],
  });
}

const reference = (line: LabResultLine) =>
  line.referenceLow !== null && line.referenceHigh !== null
    ? `${line.referenceLow} to ${line.referenceHigh} ${line.unit}`.trim()
    : line.referenceLow !== null
      ? `${line.referenceLow} ${line.unit} or more`
      : line.referenceHigh !== null
        ? `${line.referenceHigh} ${line.unit} or less`
        : line.referenceText;

export function labReportPdf(context: RecordContext, lines: LabResultLine[], at: Date) {
  return renderRecordPdf({
    title: 'Laboratory report',
    context,
    at,
    blocks: [
      {
        heading: 'Results',
        items: lines.map((line) => {
          const range = reference(line);
          return [
            line.test.name,
            `Result: ${line.valueNumeric !== null ? `${line.valueNumeric} ${line.unit}`.trim() : (line.valueText ?? '')}`,
            range ? `Reference: ${range}` : null,
            line.interpretation ? `Reading: ${words(line.interpretation)}` : null,
            `Sample date: ${day(line.effectiveAt)}`,
            line.issuedAt ? `Reported: ${day(line.issuedAt)}` : null,
            line.performingLab ? `Laboratory: ${line.performingLab}` : null,
            line.status === 'AMENDED'
              ? 'This result was amended after it was first reported.'
              : null,
          ];
        }),
      },
    ],
  });
}

export function immunizationPdf(context: RecordContext, lines: ImmunizationLine[], at: Date) {
  return renderRecordPdf({
    title: 'Immunization record',
    context,
    at,
    blocks: [
      {
        heading: 'Vaccines',
        items: lines.map((line) => [
          `${line.vaccineName}${line.status === 'NOT_DONE' ? ' (not given)' : ''}`,
          `Date: ${day(line.occurredOn)}`,
          line.doseNumber ? `Dose number: ${line.doseNumber}` : null,
          line.lotNumber ? `Lot: ${line.lotNumber}` : null,
          line.performerText ? `Given by: ${line.performerText}` : null,
          line.primarySource ? null : 'Recorded from what the patient or a document said.',
        ]),
      },
    ],
  });
}

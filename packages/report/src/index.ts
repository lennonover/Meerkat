export {
  REPORT_SCHEMA_VERSION,
  buildReport,
  summarizeContract,
  type ReportRun,
  type ReportAuditInput,
  type ReportInput,
  type ReportCaseCheck,
  type ReportCase,
  type ReportSubjectSummary,
  type ReportCheckRow,
  type ReportModel,
} from './model.js'
export { renderTerminalReport } from './terminal.js'
export { renderHtmlReport, escapeHtml } from './html.js'

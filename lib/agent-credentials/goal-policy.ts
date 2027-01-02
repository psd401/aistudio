/**
 * What an unattended goal check may ask the credential broker for: reads, and
 * nothing that changes, creates or pays for something. An allowlist, so a new
 * operation or tool is refused until somebody adds it here.
 */

const PSD_DATA_READ_TOOLS: ReadonlySet<string> = new Set([
  "query_data",
  "list_available_tables",
  "inspect_table_schema",
  "view_table_permissions",
  "check_lessons",
])

const PRR_READ_TOOLS: ReadonlySet<string> = new Set([
  "psd_prr_requests_list",
  "psd_prr_request_get",
  "psd_prr_overdue_requests_list",
  "psd_prr_collection_tasks_list",
  "psd_prr_record_systems_list",
  "psd_prr_exemptions_list",
  "psd_prr_audit_log_search",
  "psd_prr_capabilities_list",
])

function isNamedIn(tools: ReadonlySet<string>, name: unknown): boolean {
  return typeof name === "string" && tools.has(name)
}

export function isGoalCredentialRead(body: Record<string, unknown>): boolean {
  switch (body.operation) {
    case "psd-data-mcp": {
      if (body.method === "tools/list") return true
      const params = body.params as { name?: unknown } | null | undefined
      return isNamedIn(PSD_DATA_READ_TOOLS, params?.name)
    }
    case "prr-mcp":
      return (
        body.method === "tools/list" || isNamedIn(PRR_READ_TOOLS, body.toolName)
      )
    // Every Plaud tool the broker accepts is a read.
    case "plaud-mcp":
    case "check-skill-access":
      return true
    case "freshservice":
      return body.method === undefined || body.method === "GET"
    default:
      return false
  }
}

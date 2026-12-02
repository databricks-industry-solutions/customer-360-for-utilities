// How Genie answered an Ask the Map question (server/geniePlugin.ts
// genieLogic): its explanation, steps and tables (the query attachment's
// thoughts), the SQL, its row count, and the statement id.
export interface GenieLogic {
  description?: string;
  steps?: string;
  tables?: string[];
  sql?: string;
  rowCount?: number;
  truncated?: boolean;
  statementId?: string;
}

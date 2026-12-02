import { Alert, AlertDescription, AlertTitle } from "@databricks/appkit-ui/react";
import type { EntityFailure } from "./hooks/useEntity";

// What a drawer shows when its Lakebase read can't produce the record.

export function EntityUnavailable({ failure, onRetry }: { failure: EntityFailure; onRetry?: () => void }) {
  return (
    <Alert className="inline-alert" data-failure={failure}>
      <AlertTitle>Couldn't load this record</AlertTitle>
      <AlertDescription>
        The details service didn't respond. The map and other views still work.
        {onRetry && (
          <button type="button" className="inline-alert-retry" onClick={onRetry}>Retry</button>
        )}
      </AlertDescription>
    </Alert>
  );
}

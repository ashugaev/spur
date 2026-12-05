import type { ReactNode } from "react";
import { AlertIcon } from "@/components/icons/AlertIcon";
import { FORM_ERROR_CLASS } from "@/design/classes";

export function FormError({
  children,
  actions,
  id,
}: {
  children: ReactNode;
  actions?: ReactNode;
  id?: string;
}) {
  return (
    <div className={FORM_ERROR_CLASS} id={id} role="alert">
      <span className="mt-0.5 shrink-0">
        <AlertIcon className="h-4 w-4" />
      </span>
      <div className="min-w-0 flex-1 space-y-2 break-words">
        <div>{children}</div>
        {actions}
      </div>
    </div>
  );
}

import { Dialog } from "@blackbelt-technology/pi-dashboard-client-utils/Dialog";
import { LayerHostProvider } from "@blackbelt-technology/pi-dashboard-client-utils/LayerPortal";
import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useLocation, useSearch } from "wouter";

function CloseOnNavigation({ onClose }: { onClose: () => void }) {
  const [path] = useLocation();
  const search = useSearch();
  const route = `${path}?${search}`;
  const openedAt = useRef(route);
  useEffect(() => {
    if (openedAt.current !== route) onClose();
  }, [route, onClose]);
  return null;
}

/** Keep slot registrations and local action state alive between openings. */
export function SidebarDetailsDialog({ open, onClose, title, testId, children }: {
  open: boolean;
  onClose: () => void;
  title: string;
  testId: string;
  children: ReactNode;
}) {
  const [content] = useState(() => document.createElement("div"));
  const [host, setHost] = useState<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    if (!host) return;
    host.append(content);
    return () => content.remove();
  }, [content, host]);

  return (
    <>
      <Dialog open={open} onClose={onClose} title={title} testId={testId}>
        <CloseOnNavigation onClose={onClose} />
        <div ref={setHost} />
      </Dialog>
      <LayerHostProvider host={host}>{createPortal(children, content)}</LayerHostProvider>
    </>
  );
}

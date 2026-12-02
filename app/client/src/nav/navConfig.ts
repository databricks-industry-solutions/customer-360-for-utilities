// Declarative source of truth for the left nav rail. Adding an item is one
// entry here — NavRail and App.tsx just iterate this list.
import {
  Map,
  Smile,
  Waypoints,
  BookOpen,
  Gauge,
  Bookmark,
  Settings,
  type LucideIcon,
} from "lucide-react";

export type NavGroup = "top" | "reference" | "settings";

export interface NavItem {
  id: string;
  label: string;
  icon: LucideIcon;
  group: NavGroup;
}

// Two groups: Insights (the live analytical surfaces) and Reference (the
// metric definitions behind them), then Settings pinned to the bottom.
export const NAV_ITEMS: NavItem[] = [
  { id: "explorer", label: "Explorer", icon: Map, group: "top" },
  { id: "csat", label: "Customer Satisfaction", icon: Smile, group: "top" },
  { id: "my-focus-groups", label: "My Focus Groups", icon: Bookmark, group: "top" },

  { id: "data-model", label: "Data Model", icon: Waypoints, group: "reference" },
  { id: "documentation", label: "Documentation", icon: BookOpen, group: "reference" },
  { id: "metrics-catalog", label: "Metrics Catalog", icon: Gauge, group: "reference" },

  { id: "settings", label: "Settings", icon: Settings, group: "settings" },
];

export const GROUP_LABEL: Record<NavGroup, string> = {
  top: "Insights",
  reference: "Reference",
  settings: "",
};

export const DEFAULT_VIEW = "explorer";

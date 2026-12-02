// The Documentation pages: id, nav label, group and markdown. "Where
// everything lives" has no markdown; DocumentationView renders
// WorkspaceGuide for it.
import {
  MapPinned, Compass, RefreshCw, BrainCircuit, MessageSquareText, DatabaseZap, KeyRound, LifeBuoy,
  Headset, ZapOff, CircleDollarSign, Leaf,
  type LucideIcon,
} from "lucide-react";
import howItFitsDoc from "./how-it-fits.md?raw";
import refreshDoc from "./howto-refresh.md?raw";
import retrainDoc from "./howto-retrain.md?raw";
import genieDoc from "./howto-genie.md?raw";
import ownDataDoc from "./howto-own-data.md?raw";
import accessDoc from "./howto-access.md?raw";
import troubleshootingDoc from "./troubleshooting.md?raw";
import ucCustomerServiceDoc from "./usecase-customer-service.md?raw";
import ucOutageDoc from "./usecase-outage-reliability.md?raw";
import ucRevenueDoc from "./usecase-revenue-collections.md?raw";
import ucEeDerDoc from "./usecase-ee-der.md?raw";

export type DocGroupId = "start" | "how-to" | "use-cases";

export interface DocTopic {
  id: string;
  label: string;
  icon: LucideIcon;
  group: DocGroupId;
  content?: string;
}

export const TOPICS: DocTopic[] = [
  { id: "where-everything-lives", label: "Where everything lives", icon: MapPinned, group: "start" },
  { id: "how-it-fits", label: "How it fits together", icon: Compass, content: howItFitsDoc, group: "start" },

  { id: "refresh", label: "Refresh the data", icon: RefreshCw, content: refreshDoc, group: "how-to" },
  { id: "retrain", label: "Retrain the models", icon: BrainCircuit, content: retrainDoc, group: "how-to" },
  { id: "genie", label: "Change Ask the Map", icon: MessageSquareText, content: genieDoc, group: "how-to" },
  { id: "own-data", label: "Use your own data", icon: DatabaseZap, content: ownDataDoc, group: "how-to" },
  { id: "access", label: "Give someone access", icon: KeyRound, content: accessDoc, group: "how-to" },
  { id: "troubleshooting", label: "When something's wrong", icon: LifeBuoy, content: troubleshootingDoc, group: "how-to" },

  { id: "usecase-customer-service", label: "Customer Service", icon: Headset, content: ucCustomerServiceDoc, group: "use-cases" },
  { id: "usecase-outage-reliability", label: "Outages & Reliability", icon: ZapOff, content: ucOutageDoc, group: "use-cases" },
  { id: "usecase-revenue-collections", label: "Revenue & Collections", icon: CircleDollarSign, content: ucRevenueDoc, group: "use-cases" },
  { id: "usecase-ee-der", label: "EE & DER Programs", icon: Leaf, content: ucEeDerDoc, group: "use-cases" },
];

export const GROUPS: { id: DocGroupId; label: string }[] = [
  { id: "start", label: "Start here" },
  { id: "how-to", label: "How to" },
  { id: "use-cases", label: "Use cases" },
];


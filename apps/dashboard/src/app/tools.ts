import { ArrowsLeftRight, CurrencyCircleDollar, Path, PenNib, TerminalWindow, type Icon } from "@phosphor-icons/react";

import type { Tool } from "@/lib/api";

export const TOOL_ICON: Record<Tool, Icon> = { pay: CurrencyCircleDollar, swap: ArrowsLeftRight, bridge: Path, sign: PenNib, write: TerminalWindow };

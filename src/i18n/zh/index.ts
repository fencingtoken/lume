import { zh as core } from "./core";
import { zh as explorer } from "./explorer";
import { zh as code } from "./code";
import { zh as markdown } from "./markdown";
import { zh as git } from "./git";
import { zh as search } from "./search";
import { zh as notebook } from "./notebook";
import { zh as office } from "./office";
import { zh as media } from "./media";
import { zh as terminal } from "./terminal";
import { zh as mdToolbar } from "./mdToolbar";
import { zh as mdLive } from "./mdLive";
import { zh as update } from "./update";
import type { en } from "../en/index";

export const zh: Record<keyof typeof en, string> = {
  ...core,
  ...explorer,
  ...code,
  ...markdown,
  ...git,
  ...search,
  ...notebook,
  ...office,
  ...media,
  ...terminal,
  ...mdToolbar,
  ...mdLive,
  ...update,
};

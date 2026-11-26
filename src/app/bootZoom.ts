// Imported first by main.tsx: zoom to the last level before the styles and the
// app load, so a launch at 125% does not paint one frame at 100%. The sibling
// boot module does the same for the interface text size.
import "./bootTextSize";
import { applyUiZoom, readCachedUiZoom } from "@/lib/uiZoom";

applyUiZoom(readCachedUiZoom());

/* @tone-ui-primitive */
import { type ClassValue, clsx } from "clsx";
import { extendTailwindMerge } from "tailwind-merge";

const toneTwMerge = extendTailwindMerge({
  extend: {
    classGroups: {
      "font-size": [{ text: ["2xs"] }],
    },
  },
});

export function toneCn(...inputs: ClassValue[]): string {
  return toneTwMerge(clsx(inputs));
}

export const cn = toneCn;

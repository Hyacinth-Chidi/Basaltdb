import { createContext } from 'react';

/** What a `Field` tells the control inside it: the id its label points at, and its hint/error ids. */
export interface FieldControl {
  id: string;
  describedBy: string | undefined;
  invalid: boolean;
}

export const FieldContext = createContext<FieldControl | null>(null);

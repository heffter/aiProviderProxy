import { randomUUID } from 'node:crypto';

/** An id for a tool call whose provider sent none (Task 145). */
export const newCallId = (): string => `call_${randomUUID().replace(/-/g, '')}`;

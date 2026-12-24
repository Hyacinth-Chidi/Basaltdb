import { randomBytes } from 'node:crypto';

/** What the tests use of Testcontainers, where BASALT_TEST_PG_HOME replaces Docker (vitest.config.ts aliases it). */
export interface StartedNetwork { getName(): string; stop(): Promise<void> }
export interface StartedTestContainer { stop(): Promise<void> }

export class Network {
  async start(): Promise<StartedNetwork> {
    const name = `native-${randomBytes(6).toString('hex')}`;
    return { getName: () => name, stop: async () => {} };
  }
}

const NEEDS_DOCKER = 'This test needs Docker: unset BASALT_TEST_PG_HOME and run it where Docker is';
export class GenericContainer {
  constructor() {
    throw new Error(NEEDS_DOCKER);
  }
}
export const Wait = {};
export const getContainerRuntimeClient = async (): Promise<never> => {
  throw new Error(NEEDS_DOCKER);
};

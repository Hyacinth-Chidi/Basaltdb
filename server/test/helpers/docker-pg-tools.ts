import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import type { StartedNetwork } from 'testcontainers';
import {
  OLD_CLIENT, spawnTool, toolArgs, toolEnv, usesOldClient, type PgTool, type PgTools, type ToolRun, type ToolTarget,
} from '../../src/backups/pg-tools.js';
import { OLD_PG_IMAGES, PG_IMAGES } from './images.js';
import { NATIVE_PG_HOME, nativeEndpoint, nativeTool } from './native-pg.js';
import { aliasAt } from './pg.js';

/**
 * LocalPgTools for tests: the newest client (or the old one, as usesOldClient says) runs in a throwaway container on `network`, where `hostFor(major)` names
 * the server. It gets the production environment (bar PATH) through `-e NAME`, which docker reads from its own
 * environment, so no value (the password included) is on any command line. Stdio is piped as in production.
 * `--sig-proxy=false`: kill() ends the docker CLI itself, as it would end pg_dump in production (exit code null on
 * every OS), and stops the container with `docker kill`. It logs in as basalt_admin with `password`, or as
 * `target.login` when given, as LocalPgTools does.
 *
 * `'host'`: the container runs on the Docker host's own network, so it reaches a server at its bridge address
 * (`hostFor`) from the bridge gateway, where the test process's own connections come from too (managed-pg.ts).
 */
export class DockerPgTools implements PgTools {
  constructor(
    private readonly network: StartedNetwork | 'host',
    private readonly hostFor: (major: number) => string,
    private readonly password: string,
  ) {}

  /** `container`: the name of the tool's throwaway container. */
  run(tool: PgTool, target: ToolTarget, args: string[]): ToolRun & { container: string } {
    const login = target.login ?? { user: 'basalt_admin', password: this.password };
    if (NATIVE_PG_HOME) {
      const ep = target.endpoint ?? nativeEndpoint((this.network as StartedNetwork).getName(), this.hostFor(target.major));
      const env = toolEnv(ep, login.user, login.password, target.database);
      return { ...spawnTool(tool, nativeTool(usesOldClient(target.major) ? OLD_CLIENT : 19, tool), toolArgs(target, args), { ...process.env, ...env }), container: '' };
    }
    const { PATH: _hostPath, ...env } = toolEnv(
      { host: target.endpoint ? aliasAt(target.endpoint) : this.hostFor(target.major), port: 5432 }, login.user, login.password, target.database,
    );
    const name = `basalt-tool-${randomBytes(6).toString('hex')}`;
    const network = this.network === 'host' ? 'host' : this.network.getName();
    const run = spawnTool(tool, 'docker', [
      'run', '--rm', '-i', '--sig-proxy=false', '--name', name, '--network', network,
      ...Object.keys(env).flatMap((key) => ['-e', key]),
      usesOldClient(target.major) ? OLD_PG_IMAGES[OLD_CLIENT] : PG_IMAGES[19], tool, ...toolArgs(target, args),
    ], { ...process.env, ...env });
    return {
      ...run,
      container: name,
      kill: () => {
        // Ending the docker CLI alone would leave the tool running in its container.
        execFile('docker', ['kill', name], () => {});
        run.kill();
      },
    };
  }
}

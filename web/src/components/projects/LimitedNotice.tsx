import type { ProjectDetail } from '@basalt/shared';
import { limitedText } from '../../lib/adopted';
import { Notice } from '../backups/Notice';

/** An adopted project whose login others depend on: what Basalt won't do, and why. */
export function LimitedNotice({ project }: { project: ProjectDetail }) {
  if (project.limitedReason === null) return null;
  return (
    <Notice tone="warn">
      <strong className="font-semibold">Shared login.</strong> <span className="font-mono">{project.roleName}</span> {limitedText(project.limitedReason)}, so its
      password and connection limit can’t be changed here. Backups and restores work as usual. “Give an app its own login” in the install guide shows
      how to separate them.
    </Notice>
  );
}

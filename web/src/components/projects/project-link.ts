/**
 * Link/navigate target for a project's page. The `/projects/$name` route arrives with the project pages;
 * until the router knows it the typed `to` is cast.
 */
export function projectTarget(name: string): { to: never; params: never } {
  return { to: '/projects/$name' as never, params: { name } as never };
}

import { index, route, type RouteConfig } from "@react-router/dev/routes";

export default [
  index("routes/_index.tsx"),
  route("resources", "routes/resources._index.tsx"),
  route("resources/:name", "routes/resources.$name.tsx"),
] satisfies RouteConfig;

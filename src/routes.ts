import type { Application } from 'express';

function split(value: any): string {
  if (typeof value === 'string') {
    return value;
  } else if (value.fast_slash) {
    return '';
  } else {
    const match = value
      .toString()
      .replace('/?', '')
      .replace('(?=/|$)', '$')
      .match(/^\/\^((?:\\[.*+?^${}()|[\]\\/]|[^.*+?^${}()|[\]\\/])*)\$\//);

    return match
      ? match[1].replace(/\\(.)/g, '$1')
      : '<complex:' + value.toString() + '>';
  }
}

function getRoutesOfLayer(path: string, layer: any): any[] {
  if (layer.method) {
    return [{ method: layer.method.toUpperCase(), path }];
  } else if (layer.route) {
    return getRoutesOfLayer(
      path + split(layer.route.path),
      layer.route.stack[0],
    );
  } else if (layer.name === 'router' && layer.handle.stack) {
    let routes: string[] = [];

    layer.handle.stack.forEach(function (stackItem: any) {
      routes = routes.concat(
        getRoutesOfLayer(path + split(layer.regexp), stackItem),
      );
    });

    return routes;
  }

  return [];
}

export function listRoutes(app: Application): string[] {
  const routes: string[] = [];

  for (const layer of app._router.stack) {
    routes.push(...getRoutesOfLayer('', layer));
  }

  return routes;
}

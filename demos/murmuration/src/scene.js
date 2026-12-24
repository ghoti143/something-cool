/*
 * Where the watcher stands. A fixed camera at head height, tilted up a little, looking along +z
 * with +x to the right and +y up. Pure maths, shared by the page and the tests; the shaders are
 * handed the same numbers.
 */
(function (root) {
  'use strict';
  const DEG = Math.PI / 180;
  const VOLUME = 4.5;      // cubic metres of roost per bird: the flock itself is several times denser

  /** aspect = width / height. `f` is the focal length in units of half the picture height. */
  function camera(aspect) {
    const pitch = 12 * DEG, fov = 34 * DEG;
    return { aspect, f: 1 / Math.tan(fov / 2), eyeY: 1.7, pitch, sin: Math.sin(pitch), cos: Math.cos(pitch) };
  }

  /** World point to picture coordinates (-1..1 each way, y up) plus its depth along the view. */
  function project(cam, x, y, z) {
    const h = y - cam.eyeY, up = h * cam.cos - z * cam.sin, depth = h * cam.sin + z * cam.cos;
    return { x: x * cam.f / (cam.aspect * depth), y: up * cam.f / depth, depth };
  }

  /** The world point seen at picture coordinates (px, py) at the given depth. */
  function unproject(cam, px, py, depth) {
    const right = px * cam.aspect * depth / cam.f, up = py * depth / cam.f;
    return [right, cam.eyeY + up * cam.cos + depth * cam.sin, depth * cam.cos - up * cam.sin];
  }

  /** Unit vector from the eye through picture coordinates (px, py). */
  function ray(cam, px, py) {
    const p = unproject(cam, px, py, 1), x = p[0], y = p[1] - cam.eyeY, z = p[2], l = Math.hypot(x, y, z);
    return [x / l, y / l, z / l];
  }

  /**
   * The roost: the ellipsoid the flock is free to roam, sized to fill the sky in the picture and
   * placed far enough away that `count` birds have VOLUME cubic metres each inside it.
   */
  function roost(cam, count) {
    const a = 0.64 * cam.aspect / cam.f, tall = 0.5 / cam.f;
    const rx = Math.min(a, tall * 3.2), ry = Math.min(tall, rx * 1.5), rz = 0.55 * Math.sqrt(rx * ry);
    const depth = Math.cbrt(Math.max(count, 2000) * VOLUME / (4.19 * rx * ry * rz));
    const c = unproject(cam, 0, 0.15, depth);
    return { x: c[0], y: c[1], z: c[2], rx: rx * depth, ry: ry * depth, rz: rz * depth, depth };
  }

  root.Scene = { camera, project, unproject, ray, roost };
})(typeof globalThis !== 'undefined' ? globalThis : window);

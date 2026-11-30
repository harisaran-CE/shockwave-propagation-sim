# Flowline developer notes

## Architecture

- `browser_app/flowline-sim.js` owns the browser's microscopic vehicle model,
  fixed-step updates, following and lane-change rules, vehicle profiles,
  collision observations, and simulation metrics.
- `browser_app/microscopic.js` owns the browser UI, simulation controls,
  rendering snapshots, exports, editor settings, and crash-observation UI.
- `browser_app/flowline-3d.js` is presentation-only. It consumes render
  snapshots and must not modify simulation state.
- `browser_app/index.html` and `browser_app/microscopic.css` provide the UI.
- `traffic_micro.py`, `traffic_sim.py`, and desktop applications are separate
  models and are not used by the browser app.

## Source-of-truth rule

Vehicle state is owned by the browser simulation. The 2D canvas, Three.js
renderer, inspector, editor controls, and exports read that state. Rendering
must never advance or mutate the simulation.

## Configuration

`SIM_CONFIG` and the model time step are defined in
`browser_app/flowline-sim.js`. Browser frame scheduling and UI behavior are in
`browser_app/microscopic.js`. Three.js presentation constants remain local to
`flowline-3d.js`. Risk weights are stored with the scenario document and are
explicitly heuristic and uncalibrated.

The browser halt-and-overtake rules are guarded by `AGENTS.md` and the Node
regression `tests/flowline-halt-regression.js`. Run it with
`node tests/flowline-halt-regression.js` before changing those rules.

## Adding a vehicle type

1. Add its dimensions, color, and driving ranges to `profiles` in
   `browser_app/flowline-sim.js`.
2. Add its arrival probability to `ARRIVAL_MIX`.
3. Add its display swatch/count if the UI needs a separate readout.
4. Add its low-poly silhouette and instanced layer in `flowline-3d.js`.
5. Update the browser guide and verify that exports retain units.

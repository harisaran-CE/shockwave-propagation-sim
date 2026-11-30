'use strict';

const assert = require('node:assert/strict');
global.window = {};
require('../browser_app/flowline-sim.js');
const Sim = window.FlowlineSim;

const seeds = [41, 42, 43, 44, 45];
const followerKinds = ['car', 'motorcycle', 'rickshaw', 'bus', 'truck'];
const obstacleKinds = ['bus', 'truck'];

function worldFor(seed, arrivalRatePerMin = 0) {
  return {
    scenario: 'normal',
    closedLane: null,
    barrierPositionM: 320,
    speedLimitKmh: 60,
    seed,
    arrivalRatePerMin,
    variationPct: 25,
    risk: { speed: 0.35, density: 0.25, conflict: 0.25, crash: 0.15 }
  };
}

function stepFor(world, state, seconds) {
  const steps = Math.round(seconds / Sim.STEP);
  for (let i = 0; i < steps; i += 1) Sim.step(world, state);
}

function pairPasses(seed, obstacleKind, lane, followerKind) {
  const world = worldFor(seed);
  const state = Sim.createState(world);
  const follower = Sim.createVehicle(0, followerKind, lane, 205, state.random, 60);
  const obstacle = Sim.createVehicle(1, obstacleKind, lane, 230, state.random, 60);
  follower.speed = 0;
  obstacle.requestedSpeedKmh = 0;
  obstacle.speed = 0;
  const stoppedAt = obstacle.position;
  const stoppedLateral = obstacle.lateralPositionM;
  state.vehicles = [follower, obstacle];
  state.nextId = 2;
  state.nextArrival = Infinity;

  stepFor(world, state, 90);

  const cleared = follower.position - obstacle.position
    > (follower.length + obstacle.length) / 2;
  assert.ok(cleared, `${followerKind} did not pass halted ${obstacleKind} in lane ${lane}, seed ${seed}`);
  assert.equal(obstacle.position, stoppedAt, 'halted vehicle moved longitudinally');
  assert.equal(obstacle.lateralPositionM, stoppedLateral, 'halted vehicle moved laterally');
  assert.equal(state.crashes.length, 0, 'pass caused a recorded collision');
}

function fullTrafficDoesNotRetryStalledMoves() {
  const world = worldFor(41, 24);
  const state = Sim.createState(world);
  stepFor(world, state, 30);

  // Seed 41 has this naturally spawned rickshaw in the corridor at 30 s.
  const obstacle = state.vehicles.find((vehicle) => vehicle.id === 12);
  assert.ok(obstacle, 'expected seed vehicle was not present');
  const stoppedAt = obstacle.position;
  obstacle.requestedSpeedKmh = 0;
  obstacle.speed = 0;
  const changesAtHalt = state.laneChanges;
  stepFor(world, state, 90);

  assert.equal(obstacle.position, stoppedAt, 'halted vehicle moved longitudinally');
  assert.equal(obstacle.speed, 0, 'halted vehicle accelerated');
  assert.ok(state.laneChanges - changesAtHalt < 150,
    'full-traffic run is repeatedly registering lateral retries');
  assert.equal(state.crashes.length, 0, 'full-traffic halt run recorded a collision');
}

let cases = 0;
for (const seed of seeds) {
  for (const obstacleKind of obstacleKinds) {
    for (const lane of [0, 1]) {
      for (const followerKind of followerKinds) {
        pairPasses(seed, obstacleKind, lane, followerKind);
        cases += 1;
      }
    }
  }
}
fullTrafficDoesNotRetryStalledMoves();
console.log(`PASS: ${cases} halt/overtake combinations and 1 full-traffic retry regression.`);

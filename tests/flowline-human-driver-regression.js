'use strict';

const assert = require('node:assert/strict');
global.window = {};
require('../browser_app/flowline-sim.js');
const Sim = window.FlowlineSim;

const makeWorld = (seed, arrivalRatePerMin = 0) => ({
  scenario: 'normal', closedLane: null, barrierPositionM: 400,
  speedLimitKmh: 100, seed, arrivalRatePerMin, variationPct: 25,
  risk: { speed: 0.35, density: 0.25, conflict: 0.25, crash: 0.15 }
});

function stepFor(world, state, seconds, observe = () => {}) {
  for (let i = 0; i < Math.round(seconds / Sim.STEP); i += 1) {
    Sim.step(world, state);
    observe();
  }
}

const fastVehicles = new Set();
for (const seed of [41, 42, 43, 44, 45]) {
  const world = makeWorld(seed, 24);
  const state = Sim.createState(world);
  const peaks = { car: 0, motorcycle: 0 };
  stepFor(world, state, 60, () => {
    for (const vehicle of state.vehicles) {
      if (vehicle.kind in peaks) peaks[vehicle.kind] = Math.max(peaks[vehicle.kind], vehicle.speed * 3.6);
      if ((vehicle.kind === 'car' || vehicle.kind === 'motorcycle')
        && vehicle.speed * 3.6 >= 92 && vehicle.speed * 3.6 <= 106) {
        fastVehicles.add(`${seed}:${vehicle.id}`);
      }
    }
  });
  console.log(`seed ${seed}: peak car ${peaks.car.toFixed(1)} km/h, motorcycle ${peaks.motorcycle.toFixed(1)} km/h`);
}
assert.ok(fastVehicles.size >= 2, 'fewer than two cars/motorcycles reached 92–106 km/h');

function assertOvertakeScenario(obstacleKind, stopped) {
  const world = makeWorld(41);
  const state = Sim.createState(world);
  const follower = Sim.createVehicle(0, 'car', 0, 100, state.random, 100);
  const obstacle = Sim.createVehicle(1, obstacleKind, 0, 200, state.random, 100);
  follower.speed = 25;
  follower.speedRatio = 1.0;
  follower.desiredSpeed = world.speedLimitKmh / 3.6;
  follower.accelerationLimit = 3.2;
  obstacle.speed = stopped ? 0 : 17.5;
  obstacle.speedRatio = stopped ? obstacle.speedRatio : 18.5 / (world.speedLimitKmh / 3.6);
  obstacle.desiredSpeed = stopped ? 0 : 18.5;
  if (stopped) obstacle.requestedSpeedKmh = 0;
  state.vehicles = [follower, obstacle];
  state.nextArrival = Infinity;

  const monitored = stopped ? [follower] : [follower, obstacle];
  const lowSpeedTimes = new Map(monitored.map((vehicle) => [vehicle.id, 0]));
  const maximumLowSpeedTimes = new Map(monitored.map((vehicle) => [vehicle.id, 0]));
  let firstBrakeGap = null;
  let transition = null;
  const completedTransitions = [];
  stepFor(world, state, 25, () => {
    for (const vehicle of monitored) {
      const duration = vehicle.speed < 0.1 ? lowSpeedTimes.get(vehicle.id) + Sim.STEP : 0;
      lowSpeedTimes.set(vehicle.id, duration);
      maximumLowSpeedTimes.set(vehicle.id, Math.max(maximumLowSpeedTimes.get(vehicle.id), duration));
    }
    if (firstBrakeGap === null && follower.acceleration < -0.2) {
      firstBrakeGap = obstacle.position - obstacle.length / 2
        - follower.position - follower.length / 2;
    }
    if (follower.lateralChangeFromM !== null) {
      if (!transition) transition = { duration: follower.lateralChangeDuration, speeds: [] };
      transition.speeds.push(Math.abs(follower.lateralSpeedMps));
    } else if (transition) {
      completedTransitions.push(transition);
      transition = null;
    }
  });

  assert.ok(state.overtakes > 0, `car did not overtake ${stopped ? 'stopped bus' : 'slow truck'}`);
  assert.equal(state.crashes.length, 0, 'overtake caused a recorded collision');
  const stuckCount = [...maximumLowSpeedTimes.values()].filter((duration) => duration >= 8).length;
  assert.equal(stuckCount, 0, 'STUCK_COUNT must be zero');
  assert.ok(firstBrakeGap > 50, 'driver waited too long to start braking');
  assert.ok(completedTransitions.length > 0, 'no completed steering transition was observed');
  for (const change of completedTransitions) {
    assert.ok(change.duration >= 1.8 && change.duration <= 3.0, 'steering duration outside 1.8–3.0 seconds');
    const peak = Math.max(...change.speeds);
    assert.ok(change.speeds[0] < peak * 0.5, 'steering did not ramp up smoothly');
    assert.ok(change.speeds.at(-1) < peak * 0.5, 'steering did not settle smoothly');
  }
  if (stopped) assert.equal(obstacle.position, 200, 'stopped bus moved');
}

assertOvertakeScenario('truck', false);
assertOvertakeScenario('bus', true);
console.log(`PASS: ${fastVehicles.size} near-limit vehicles, slow-truck and stopped-bus overtakes, smooth braking/steering, STUCK_COUNT=0.`);

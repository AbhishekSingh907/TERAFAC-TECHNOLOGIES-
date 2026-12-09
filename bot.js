export const metadata = {
  id: 'adaptive-combat-harvester', aliases: [], name: 'Adaptive Combat Harvester',
  author: 'Student', description: 'Resource collection, interception and energy-aware combat.', tier: 'bot',
};

const memory = new Map();
const DT = 1 / 20;
const TURN_SPEED = 3.2;
const FORWARD_SPEED = 7;
const MATCH_TICKS = 120 * 20;
const PAD = 0.95;
const FALLBACK_RADIUS = 2.3;
const OFFSETS = [0, 0.45, -0.45, 0.85, -0.85, 1.3, -1.3, 1.8, -1.8, 2.5, -2.5, Math.PI];
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
function angle(a) {
  if (a > Math.PI || a <= -Math.PI) {
    a %= 2 * Math.PI;
    if (a > Math.PI) a -= 2 * Math.PI;
    if (a <= -Math.PI) a += 2 * Math.PI;
  }
  return a;
}
const dist = (a, b) => Math.hypot(a.x - b.x, a.z - b.z);
const positive = v => Number.isFinite(v) && v > 0;

function getMemory(state) {
  const s = state.self;
  if (state.tick === 0 || !memory.has(s.id) || state.tick < memory.get(s.id).tick) {
    memory.set(s.id, { obstacles: new Map(), shapes: [], tick: state.tick, charge: false,
      patrol: 0, side: 0, lastHeading: null, stuckUntil: -1,
      sampleX: s.x, sampleZ: s.z, sampleTick: state.tick, movingTicks: 0,
      previousBattery: s.battery, drainRate: 0, skipDrainSample: false,
      enemy: null, huntUntil: -1, huntRetry: -1, evadeUntil: -1,
      previousHealth: s.health, previousDisabled: false });
  }
  return memory.get(s.id);
}

function obstacleShape(o) {
  if ([o.minX, o.maxX, o.minZ, o.maxZ].every(Number.isFinite) &&
      o.maxX > o.minX && o.maxZ > o.minZ) {
    return { x: (o.minX + o.maxX)/2, z: (o.minZ + o.maxZ)/2,
      hx: (o.maxX - o.minX)/2 + PAD, hz: (o.maxZ - o.minZ)/2 + PAD };
  }
  if (!Number.isFinite(o.x) || !Number.isFinite(o.z)) return null;
  const hx = positive(o.halfWidth) ? o.halfWidth : positive(o.width) ? o.width / 2 : null;
  const hz = positive(o.halfDepth) ? o.halfDepth : positive(o.depth) ? o.depth / 2 : null;
  if (hx !== null && hz !== null) return { x: o.x, z: o.z, hx: hx + PAD, hz: hz + PAD };
  return { x: o.x, z: o.z, r: (positive(o.radius) ? o.radius : FALLBACK_RADIUS) + PAD };
}

function updateMemory(state, m) {
  const s = state.self;
  for (const o of state.visibleObstacles) {
    const key = o.id ?? `${o.x},${o.z}`;
    if (!m.obstacles.has(key)) {
      const shape = obstacleShape(o);
      if (shape) {
        shape.bx = shape.r ?? shape.hx;
        shape.bz = shape.r ?? shape.hz;
        m.obstacles.set(key, shape);
        m.shapes.push(shape);
      }
    }
  }
  if (state.tick > m.tick) {
    const elapsed = (state.tick - m.tick) * DT;
    const loss = (m.previousBattery - s.battery) / elapsed;
    if (!m.skipDrainSample && loss >= 0 && loss < 15) {
      m.drainRate = m.drainRate * 0.97 + loss * 0.03;
    }
  }
  if (m.previousDisabled && !s.disabled) {
    m.charge = false; m.huntUntil = -1; m.huntRetry = -1;
    m.evadeUntil = -1; m.stuckUntil = -1; m.lastHeading = null;
    m.movingTicks = 0; m.sampleTick = state.tick;
    m.sampleX = s.x; m.sampleZ = s.z;
  }
  if (Number.isFinite(s.health) && Number.isFinite(m.previousHealth) &&
      s.health < m.previousHealth) m.evadeUntil = state.tick + 35;
  m.previousHealth = s.health;
  m.previousDisabled = !!s.disabled;
  m.previousBattery = s.battery;
  m.skipDrainSample = false;
  m.tick = state.tick;
  if (state.tick - m.sampleTick >= 12) {
    if (m.movingTicks >= 7 && Math.hypot(s.x-m.sampleX, s.z-m.sampleZ) < 0.45) {
      m.stuckUntil = state.tick + 16;
      m.side = m.side === 1 ? -1 : 1;
      m.lastHeading = null;
    }
    m.sampleX = s.x; m.sampleZ = s.z;
    m.sampleTick = state.tick; m.movingTicks = 0;
  }
}

function drive(actions, m, move, turn) {
  actions.move(clamp(move, -1, 1));
  actions.turn(clamp(turn, -1, 1));
  if (Math.abs(move) > 0.35) m.movingTicks++;
}

function blockedBy(o, x, z, dx, dz) {
  const px = x-o.x, pz = z-o.z;
  if ((px > o.bx && px+dx > o.bx) ||
      (px < -o.bx && px+dx < -o.bx) ||
      (pz > o.bz && pz+dz > o.bz) ||
      (pz < -o.bz && pz+dz < -o.bz)) return false;
  if (o.r !== undefined) {
    const r2 = o.r*o.r;
    if (px*px+pz*pz < r2) return px*dx+pz*dz < -0.001;
    const len2 = dx*dx+dz*dz;
    const t = len2 ? clamp(-(px*dx+pz*dz)/len2, 0, 1) : 0;
    const ax = px+t*dx, az = pz+t*dz;
    return ax*ax+az*az < r2;
  }
  if (Math.abs(px) < o.hx && Math.abs(pz) < o.hz) {
    const before = Math.max(Math.abs(px)-o.hx, Math.abs(pz)-o.hz);
    const after = Math.max(Math.abs(px+dx)-o.hx, Math.abs(pz+dz)-o.hz);
    return after <= before + 0.001;
  }
  let lo = 0, hi = 1;
  if (Math.abs(dx) < 1e-8) { if (Math.abs(px) >= o.hx) return false; }
  else {
    const a = (-o.hx-px)/dx, b = (o.hx-px)/dx;
    lo = Math.max(lo, Math.min(a,b)); hi = Math.min(hi, Math.max(a,b));
  }
  if (Math.abs(dz) < 1e-8) { if (Math.abs(pz) >= o.hz) return false; }
  else {
    const a = (-o.hz-pz)/dz, b = (o.hz-pz)/dz;
    lo = Math.max(lo, Math.min(a,b)); hi = Math.min(hi, Math.max(a,b));
  }
  return lo <= hi;
}

function clearPath(state, m, heading, length) {
  const {self:s, arena:a} = state;
  const dx = Math.cos(heading)*length, dz = Math.sin(heading)*length;
  const mx = Math.max(0, a.halfWidth-1.0), mz = Math.max(0, a.halfDepth-1.0);
  if (Math.abs(s.x+dx) > Math.max(mx, Math.abs(s.x)) ||
      Math.abs(s.z+dz) > Math.max(mz, Math.abs(s.z))) return false;
  for (let i=0; i<m.shapes.length; i++) {
    if (blockedBy(m.shapes[i], s.x, s.z, dx, dz)) return false;
  }
  return true;
}

function steer(state, actions, m, target, stopRadius = 0.5) {
  const s = state.self;
  const d = dist(s,target);
  if (d <= stopRadius) { drive(actions,m,0,0); return; }
  const desired = Math.atan2(target.z-s.z,target.x-s.x);
  const look = clamp(d-stopRadius+0.35, 0.45, 3.8);
  if (state.tick < m.stuckUntil && clearPath(state,m,s.heading+Math.PI,1.6)) {
    drive(actions,m,-0.7,0); return;
  }
  let selected = desired, found = clearPath(state,m,desired,look);
  if (found) m.side = 0;
  else {
    let best = Infinity;
    for (let i=1;i<OFFSETS.length;i++) {
      const off = OFFSETS[i], h = desired + off;
      if (Math.abs(off) >= best) continue;
      const side = Math.sign(off);
      const cost = Math.abs(off) + 0.25*Math.abs(angle(h-s.heading)) +
        (m.side && side !== m.side ? 0.65 : 0) +
        (m.lastHeading === null ? 0 : 0.18*Math.abs(angle(h-m.lastHeading)));
      if (cost < best && clearPath(state,m,h,look)) { best=cost; selected=h; found=true; }
    }
    if (found) m.side = Math.sign(angle(selected-desired));
  }
  if (!found) {
    drive(actions,m,0,m.side || 1); return;
  }
  m.lastHeading=selected;
  const diff=angle(selected-s.heading);
  const turn=clamp(diff*2.2,-1,1);
  const speed=clamp((d-stopRadius)*1.2,0.25,1)*Math.max(0,Math.cos(diff));
  const nextHeading=s.heading+turn*TURN_SPEED*DT;
  const safe = Math.abs(diff)<=0.75 && clearPath(state,m,s.heading,Math.min(1.0,look)) &&
               clearPath(state,m,nextHeading,Math.min(1.0,look));
  drive(actions,m,Math.abs(diff)>0.75 || !safe ? 0 : speed,turn);
}

function nearestCharger(state) {
  let best=null, d=Infinity;
  for (const c of state.chargingStations) {
    if (!c.online) continue;
    const n=dist(state.self,c);
    if (n<d) { best=c; d=n; }
  }
  return {station:best,distance:d};
}

function speedEstimate(state) {
  const penalty=state.rules?.cargoSpeedPenaltyPerItem ?? 0;
  return FORWARD_SPEED*clamp(1-penalty*state.self.inventory,0.45,1)*0.75;
}

function energyReserve(state,m,charger) {
  const mult=state.rules?.batteryDrainMultiplier ?? 1;
  const rate=Math.max(1.7*mult,m.drainRate);
  if (!charger.station) return 12*mult;
  const travel=Math.max(0,charger.distance-charger.station.radius)/speedEstimate(state);
  return clamp(rate*(travel*(mult>1 ? 1.65 : 1.45)+3)+10,12,94);
}

function pickResource(state,m) {
  let best=null, bestCost=Infinity;
  const s=state.self;
  for (const r of state.visibleResources) {
    const d=dist(s,r);
    const h=Math.atan2(r.z-s.z,r.x-s.x);
    let cost=d+0.85*Math.abs(angle(h-s.heading))+
      (s.inventory>0 ? 0.25*dist(r,state.homeBase) : 0.10*dist(r,state.homeBase));
    if (cost>=bestCost) continue;
    if (!clearPath(state,m,h,Math.max(0,d-2.0))) cost+=4;
    if (cost<bestCost) { best=r; bestCost=cost; }
  }
  return best;
}

const PATROL = [[.45,-.60],[0,-.55],[-.42,-.35],[-.42,.45],
  [0,.60],[.45,.60],[.30,0],[0,0]];
function patrolTarget(state,m) {
  const a=state.arena, s=state.self;
  const side=state.homeBase.x<0 ? -1 : 1;
  const points=PATROL;
  let p=points[m.patrol%points.length];
  let target={x:side*p[0]*a.halfWidth,z:p[1]*a.halfDepth};
  if (dist(s,target)<2.3 || (state.tick%100===0 && state.tick>0)) {
    p=points[++m.patrol%points.length];
    target={x:side*p[0]*a.halfWidth,z:p[1]*a.halfDepth};
  }
  return target;
}

function observeEnemy(state,m) {
  const s=state.self;
  let enemy=null, best=Infinity;
  for (const o of state.visibleOpponents) {
    if (o.disabled || o.shielded || !Number.isFinite(o.x) || !Number.isFinite(o.z)) continue;
    const d=dist(s,o);
    const cost=d-(o.inventory>0 ? 1.2 : 0)-(o.health<=25 ? 2 : 0);
    if (cost<best) { best=cost; enemy=o; }
  }
  if (!enemy) {
    if (m.enemy && state.tick-m.enemy.tick>20) m.enemy=null;
    return null;
  }
  const previous=m.enemy;
  let vx=0,vz=0;
  if (previous && previous.id===enemy.id && state.tick>previous.tick && state.tick-previous.tick<=10) {
    const dt=(state.tick-previous.tick)*DT;
    vx=(enemy.x-previous.x)/dt; vz=(enemy.z-previous.z)/dt;
    const speed=Math.hypot(vx,vz);
    if (speed>9) { vx=0; vz=0; }
    else { vx=.55*vx+.45*previous.vx; vz=.55*vz+.45*previous.vz; }
  }
  m.enemy={id:enemy.id,x:enemy.x,z:enemy.z,vx,vz,tick:state.tick};
  return enemy;
}

function enemyBearing(s,o) {
  return angle(Math.atan2(o.z-s.z,o.x-s.x)-s.heading);
}

function fire(state,actions,m,o,reserve,remaining,rate) {
  if (!o) return false;
  const s=state.self, rules=state.rules ?? {}, mult=rules.batteryDrainMultiplier ?? 1;
  const cost=8*mult;
  const d=dist(s,o), bearing=enemyBearing(s,o);
  if (s.attackCooldown!==0 || d>6.4 || Math.abs(bearing)>.56) return false;
  if (!Number.isFinite(o.health) && !(o.inventory>0)) return false;
  const lethal=o.health>0 && o.health<=25;
  const steal=o.inventory>0 && s.inventory<s.maxInventory;
  const aggressive=(rules.scores?.STEAL ?? 15)+(rules.scores?.DISABLE ?? 30) >= 55;
  const health=s.health ?? 100;
  const defensive=d<5.8 && (state.tick<m.evadeUntil || health<=50);
  if (!lethal && !steal && !aggressive && !defensive) return false;
  const safety=Math.min(reserve+3,rate*(remaining+1)+6);
  if (s.battery<cost+safety+(lethal || steal ? 0 : 5)) return false;
  actions.attack(); m.skipDrainSample=true;
  return true;
}

function combatTarget(state,m,o,reserve,remaining,rate,fired) {
  if (!o) { m.huntUntil=-1; return null; }
  const s=state.self, rules=state.rules ?? {}, scores=rules.scores ?? {};
  const mult=rules.batteryDrainMultiplier ?? 1;
  const cost=8*mult;
  const d=dist(s,o), health=s.health ?? 100;
  const enemyHealth=Number.isFinite(o.health) ? o.health : 100;
  const lethal=enemyHealth>0 && enemyHealth<=25;
  const steal=o.inventory>0 && s.inventory<s.maxInventory;
  const strongCombat=(scores.STEAL ?? 15)+(scores.DISABLE ?? 30)>=55;
  const weak=health<=50 && enemyHealth>health;
  const affordable=s.battery-(fired?cost:0)>reserve+cost+rate*2+3;
  const danger=d<7 && (weak || (health<=25 && !lethal));
  if (danger && (!lethal || !affordable) && !s.shielded) {
    m.huntUntil=-1; m.huntRetry=state.tick+35;
    if (s.inventory>0) return {mode:'EVADE',target:state.homeBase,stop:Math.max(.2,state.homeBase.radius-.25)};
    const a=state.arena;
    const h=Math.atan2(s.z-o.z,s.x-o.x);
    let best=null,bestValue=-Infinity;
    for (const offset of [0,.85,-.85,1.5,-1.5]) {
      const h2=h+offset;
      const x=clamp(s.x+Math.cos(h2)*7,-a.halfWidth+1.5,a.halfWidth-1.5);
      const z=clamp(s.z+Math.sin(h2)*7,-a.halfDepth+1.5,a.halfDepth-1.5);
      const length=Math.hypot(x-s.x,z-s.z);
      if (length<1 || !clearPath(state,m,Math.atan2(z-s.z,x-s.x),Math.min(3.8,length))) continue;
      const value=Math.hypot(x-o.x,z-o.z)-.2*Math.abs(angle(h2-s.heading));
      if (value>bestValue) { bestValue=value; best={x,z}; }
    }
    return best ? {mode:'EVADE',target:best,stop:1} : null;
  }
  if (remaining<3 || !affordable || d>11 || s.inventory>=s.maxInventory && !lethal) {
    m.huntUntil=-1; return null;
  }
  const hits=Math.max(1,Math.ceil(enemyHealth/25));
  const canFinish=s.battery-(fired?cost:0)>reserve+hits*cost+rate*(hits*1.5+1)+3;
  const opportunity=lethal || (steal && d<8.5) ||
    (strongCombat && enemyHealth<=health && d<7.5 && canFinish);
  if (m.huntUntil>=0 && state.tick>=m.huntUntil) {
    m.huntUntil=-1; m.huntRetry=state.tick+25;
  }
  if (!opportunity || (weak && !lethal)) { m.huntUntil=-1; return null; }
  if (m.huntUntil<0) {
    if (state.tick<m.huntRetry && !lethal) return null;
    m.huntUntil=state.tick+(lethal?45:70);
  }
  const a=state.arena, lead=clamp((d-4)/7,0,.75);
  const target={x:clamp(o.x+(m.enemy?.vx ?? 0)*lead,-a.halfWidth+1.2,a.halfWidth-1.2),
    z:clamp(o.z+(m.enemy?.vz ?? 0)*lead,-a.halfDepth+1.2,a.halfDepth-1.2)};
  return {mode:'HUNT',target,stop:4.6};
}

function engage(state,actions,m,o,plan) {
  if (plan.mode==='EVADE') { steer(state,actions,m,plan.target,plan.stop); return; }
  const s=state.self, d=dist(s,o), bearing=enemyBearing(s,o);
  if (d<=5.6) {
    const turn=clamp(bearing*2.2,-1,1);
    const reverse=d<3.8 && Math.abs(bearing)<.65 && clearPath(state,m,s.heading+Math.PI,1.3);
    drive(actions,m,reverse ? -.65 : 0,turn);
    return;
  }
  steer(state,actions,m,plan.target,plan.stop);
}

export function think(state,actions) {
  const s=state.self, home=state.homeBase;
  const m=getMemory(state);
  updateMemory(state,m);
  if (s.disabled) { drive(actions,m,0,0); return; }
  const o=observeEnemy(state,m);
  const charger=nearestCharger(state);
  const reserve=energyReserve(state,m,charger);
  const remaining=Math.max(0,(MATCH_TICKS-state.tick)*DT);
  const mult=state.rules?.batteryDrainMultiplier ?? 1;
  const rate=Math.max(m.drainRate,1.7*mult);
  const homeDist=dist(s,home);
  const speed=speedEstimate(state);
  const homeETA=Math.max(0,homeDist-home.radius)/speed*1.5+1.5;
  if (homeDist<=home.radius-.05 && s.inventory>0) {
    actions.deposit(); drive(actions,m,0,0); return;
  }
  if (charger.station && s.battery<=reserve) m.charge=true;
  if (s.battery>=Math.min(98,Math.max(88,reserve+5)) || !charger.station) m.charge=false;
  const finalDeposit=s.inventory>0 && remaining<=homeETA+5 && s.battery>homeETA*rate+5;
  const chargerETA=charger.station ? Math.max(0,charger.distance-charger.station.radius)/speed*1.65+1 : Infinity;
  const needCharge=m.charge && s.battery<rate*(remaining+1)+8;
  if (charger.station && needCharge && (!finalDeposit || s.battery<homeETA*rate+8) &&
      (charger.distance<=charger.station.radius || remaining>chargerETA || s.battery<rate*remaining+4)) {
    const c=charger.station;
    if (charger.distance<=c.radius-.15) {
      drive(actions,m,0,0); actions.recharge(); m.skipDrainSample=true; return;
    }
    steer(state,actions,m,c,Math.max(.2,c.radius-.3)); return;
  }
  const fired=fire(state,actions,m,o,reserve,remaining,rate);
  if (finalDeposit || s.inventory>=s.maxInventory) {
    steer(state,actions,m,home,Math.max(.2,home.radius-.25)); return;
  }
  if (s.battery-(fired?8*mult:0)<rate*(remaining+1)+4 && remaining<chargerETA && remaining<8) {
    if (s.inventory>0 && s.battery>homeETA*rate+3) steer(state,actions,m,home,Math.max(.2,home.radius-.25));
    else drive(actions,m,0,0);
    return;
  }
  const plan=combatTarget(state,m,o,reserve,remaining,rate,fired);
  if (plan) { engage(state,actions,m,o,plan); return; }
  const resource=pickResource(state,m);
  const resourceDist=resource ? dist(s,resource) : Infinity;
  const depositScore=state.rules?.scores?.DEPOSIT ?? 20;
  const collectScore=state.rules?.scores?.COLLECT ?? 10;
  const partialThreshold=2.5+.65*homeDist+.08*(collectScore-depositScore);
  const deposit=s.inventory>0 && (!resource || (s.inventory>=2 && resourceDist>partialThreshold) ||
    (homeDist<home.radius+2 && resourceDist>4));
  if (deposit) { steer(state,actions,m,home,Math.max(.2,home.radius-.25)); return; }
  if (resource && s.inventory<s.maxInventory) {
    if (resourceDist<=2.05) { actions.collect(); drive(actions,m,0,0); return; }
    steer(state,actions,m,resource,1.85); return;
  }
  steer(state,actions,m,patrolTarget(state,m),1);
}
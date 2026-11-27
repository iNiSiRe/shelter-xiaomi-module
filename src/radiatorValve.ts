import {ChildDevice} from "./childDevice";
import {ZigbeeParam, ZigbeeQuality} from "./zigbee";
import {CallResult} from "shelter-core/module";
import {parseTuyaFrame, TuyaCommand, TuyaDatapoint, TuyaEncoder, TuyaType} from "./tuya";
import fs from "fs";
import os from "os";
import path from "path";

// Moes HY-368 radiator valve (Tuya TS0601, Zigbee2MQTT "TS0601_thermostat"). The mgl03 does not
// know the model, so the gateway's own software ignores it: its frames are read raw from the
// Silabs host on `gw/<eui>/MessageReceived`, and commands go out the same way.

const DP = {
    setpoint: 2,         // value, °C × 10
    localTemperature: 3, // value, °C × 10
    preset: 4,           // enum, PRESETS
    childLock: 7,        // bool
    calibration: 44,     // value, °C × 10
    minTemperature: 102, // value, °C
    maxTemperature: 103, // value, °C
    windowDetection: 104,// raw [on, °C, minutes]
    boostTime: 105,      // value, seconds
    force: 106,          // enum 0 normal, 1 open, 2 close
    comfort: 107,        // value, °C
    eco: 108,            // value, °C
    valve: 109,          // value, %
    batteryLow: 110,     // bool
    weekFormat: 111,     // enum 0 5+2, 1 6+1, 2 7
    workdays: 112,       // raw, 6 × [hour | flags, minute, °C]
    holidays: 113,       // raw, the same
    awayTemperature: 114,// value, °C
    windowOpen: 115,     // bool
    autoLock: 116,       // bool
    awayDays: 117,       // value, days
} as const;

export const PRESETS = ['away', 'schedule', 'manual', 'comfort', 'eco', 'boost', 'complex'] as const;
const BOOST = PRESETS.indexOf('boost');
const MANUAL = PRESETS.indexOf('manual');
export type Preset = typeof PRESETS[number];

const WEEK_FORMATS = ['5+2', '6+1', '7'];

// dp 106. Forced open, the valve stays at 100 % whatever the set point (Zigbee2MQTT shows this
// as system mode "heat": it no longer regulates); forced closed, it stays shut.
const FORCE = ['normal', 'open', 'close'];

// A command the valve has not echoed back yet is sent again, as a sleeping device may miss it.
const RETRY_AFTER = 20_000;
const ATTEMPTS = 3;

// The valve ignores Tuya's "report everything" query, and it holds its own reports (the room
// temperature, how far it is open) until something is sent to it: a write, even of a value it
// already has, makes it send them all at once. So it is nudged now and then by writing its boost
// time back unchanged, every half hour: each nudge wakes the valve and writes its memory, so no
// more often than the room temperature needs. A hand on its buttons is reported at once.
const NUDGE_EVERY = 30 * 60_000;
const DEFAULT_BOOST_TIME = 300;

// Open-window detection as the valve came: a drop of 5° within 10 minutes.
const WINDOW_DROP = 5;
const WINDOW_MINUTES = 10;

// Without a word from the valve for this long it counts as off the network.
const OFFLINE_AFTER = 2 * 3600_000;

// What the valve last said, so that the пульт has its set point and mode right after a restart;
// the valve itself cannot be asked for them.
const STATE_FILE = path.join(os.homedir(), '.shelter-xiaomi-valves.json');

export type RawSender = (nwk: string, payload: Buffer) => boolean;

type SchedulePoint = {time: string, temperature: number, current?: true};

type Pending = {datapoint: TuyaDatapoint, attempts: number, timer: NodeJS.Timeout};

export class RadiatorValve extends ChildDevice
{
    private readonly encoder = new TuyaEncoder();
    private readonly pending: Map<number, Pending> = new Map();

    private sender: RawSender | null = null;
    private nwk: string | null = null;

    private readonly state: Map<number, any> = new Map();
    private schedules: {workdays: SchedulePoint[] | null, holidays: SchedulePoint[] | null} = {workdays: null, holidays: null};
    private rawSchedules: {[dp: number]: string} = {};

    private lastSeen: number | null = null;
    private updatedAt: number = 0;
    private rssi: number | null = null;

    private saveTimer: NodeJS.Timeout | null = null;

    // The boost time as set, for the nudge to write back. Only a value reported outside boost
    // counts: during boost dp 105 may well count down, and writing that back would set it.
    private boostSetting: number | null = null;

    constructor(
        public readonly did: string,
        public readonly model: string,
        public readonly ieee: string,
    ) {
        super(did, model);

        this.restore();

        setInterval(() => this.refresh(), NUDGE_EVERY);
        setInterval(() => this.commit(), 60_000);
    }

    get properties(): object {
        const value = (dp: number) => this.state.has(dp) ? this.state.get(dp) : null;
        const tenths = (dp: number) => this.state.has(dp) ? this.state.get(dp) / 10 : null;
        const window = value(DP.windowDetection) as Buffer | null;
        const valve = value(DP.valve);
        const preset = value(DP.preset);
        const pendingSetpoint = this.pending.get(DP.setpoint)?.datapoint.value as number | undefined;
        const pendingPreset = this.pending.get(DP.preset)?.datapoint.value as number | undefined;

        return {
            available: this.lastSeen !== null && Date.now() - this.lastSeen < OFFLINE_AFTER,
            // Whether a command can go out now: after a restart not until the gateway's first
            // heartbeat, up to a minute, even while the restored state looks fresh.
            reachable: this.sender !== null && this.nwk !== null,
            localTemperature: tenths(DP.localTemperature),
            // What the valve holds, and what it was last told to hold: the пульт shows the latter
            // so that a second tap on + builds on the first before the valve has answered.
            setpoint: tenths(DP.setpoint),
            targetTemperature: pendingSetpoint !== undefined ? pendingSetpoint / 10 : tenths(DP.setpoint),
            preset: preset !== null ? PRESETS[preset] ?? `unknown:${preset}` : null,
            targetPreset: pendingPreset !== undefined ? PRESETS[pendingPreset] : (preset !== null ? PRESETS[preset] ?? null : null),
            valve,
            heating: valve === null ? null : valve > 0,
            force: value(DP.force) !== null ? FORCE[value(DP.force)] ?? `unknown:${value(DP.force)}` : null,
            childLock: value(DP.childLock),
            batteryLow: value(DP.batteryLow),
            windowDetection: window ? window[0] === 1 : null,
            windowTemperature: window && window.length >= 3 ? window[1] : null,
            windowMinutes: window && window.length >= 3 ? window[2] : null,
            windowOpen: value(DP.windowOpen),
            calibration: tenths(DP.calibration),
            minTemperature: value(DP.minTemperature),
            maxTemperature: value(DP.maxTemperature),
            comfortTemperature: value(DP.comfort),
            ecoTemperature: value(DP.eco),
            awayTemperature: value(DP.awayTemperature),
            awayDays: value(DP.awayDays),
            boostTime: value(DP.boostTime),
            autoLock: value(DP.autoLock),
            weekFormat: value(DP.weekFormat) !== null ? WEEK_FORMATS[value(DP.weekFormat)] ?? null : null,
            workdays: this.schedules.workdays,
            holidays: this.schedules.holidays,
            rssi: this.rssi,
            lastSeen: this.lastSeen,
            updatedAt: this.updatedAt,
        };
    }

    // The short address from xiaomi.yml, so that the valve can be asked for its state right after a
    // restart instead of after its first report. The address it really sends from wins.
    public hint(nwk: string): void
    {
        if (this.nwk === null) {
            this.nwk = nwk;
        }
    }

    // The short address the valve was last heard from (or the hint), for frames without its EUI.
    get address(): string | null
    {
        return this.nwk;
    }

    // The gateway hands over how to reach the valve as soon as it hears from the Silabs host.
    public attach(sender: RawSender): void
    {
        const first = this.sender === null;
        this.sender = sender;

        if (first && this.nwk !== null) {
            this.refresh();
        }
    }

    public handleTuyaMessage(nwk: string, payload: Buffer, rssi: number | null): void
    {
        const first = this.lastSeen === null;
        this.nwk = nwk;
        this.lastSeen = Date.now();
        this.rssi = rssi;

        const frame = parseTuyaFrame(payload);

        if (frame === null) {
            return;
        }

        if (frame.command === TuyaCommand.TimeSync) {
            this.send(this.encoder.timeSync());
        }

        for (const datapoint of frame.datapoints) {
            this.apply(datapoint);
        }

        if (frame.datapoints.length > 0) {
            this.updatedAt = Date.now();
        }

        this.commit();
        this.scheduleSave();

        // The first word ever: whatever else the valve holds comes with the nudge's answer.
        if (first) {
            this.refresh();
        }
    }

    private apply(datapoint: TuyaDatapoint): void
    {
        const value = datapoint.value;

        if (datapoint.dp === DP.workdays || datapoint.dp === DP.holidays) {
            this.applySchedule(datapoint.dp, value as Buffer);
            return;
        }

        if (datapoint.dp === DP.windowDetection) {
            const old = this.state.get(DP.windowDetection) as Buffer | undefined;
            if (!old || !old.equals(value as Buffer)) {
                this.state.set(DP.windowDetection, value);
            }
        } else {
            this.state.set(datapoint.dp, value);
        }

        if (datapoint.dp === DP.boostTime && this.state.get(DP.preset) !== BOOST && typeof value === 'number' && value > 0) {
            this.boostSetting = value;
        }

        // A write is done when the valve echoes its value. Any other value is an older report
        // that the valve held back (two quick taps on +: the first echo must not cancel the
        // second), or a hand on its buttons, which the retries then overrule within a minute.
        const pending = this.pending.get(datapoint.dp);
        if (pending && sameValue(pending.datapoint.value, value)) {
            clearTimeout(pending.timer);
            this.pending.delete(datapoint.dp);
        }
    }

    private applySchedule(dp: number, data: Buffer): void
    {
        const hex = data.toString('hex');
        if (this.rawSchedules[dp] !== hex) {
            this.rawSchedules[dp] = hex;
            this.schedules = {...this.schedules, [dp === DP.workdays ? 'workdays' : 'holidays']: parseSchedule(data)};
        }
    }

    private restore(): void
    {
        let saved: any;
        try {
            saved = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'))[this.ieee];
        } catch (error) {
            return;
        }

        if (!saved) {
            return;
        }

        for (const [dp, value] of Object.entries(saved.datapoints ?? {})) {
            const number = Number(dp);
            this.state.set(number, number === DP.windowDetection ? Buffer.from(String(value), 'hex') : value);
        }

        for (const [dp, hex] of Object.entries(saved.schedules ?? {})) {
            this.applySchedule(Number(dp), Buffer.from(String(hex), 'hex'));
        }

        this.lastSeen = saved.lastSeen ?? null;
        this.updatedAt = saved.updatedAt ?? 0;
        this.boostSetting = typeof saved.boostSetting === 'number' ? saved.boostSetting : null;
    }

    // Once a burst is over: a nudge's answer is a dozen frames or more, a fraction of a second apart.
    private scheduleSave(): void
    {
        if (this.saveTimer !== null) {
            clearTimeout(this.saveTimer);
        }

        this.saveTimer = setTimeout(() => {
            this.saveTimer = null;

            const datapoints: {[dp: number]: any} = {};
            for (const [dp, value] of this.state) {
                datapoints[dp] = Buffer.isBuffer(value) ? value.toString('hex') : value;
            }

            let all: any = {};
            try {
                all = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
            } catch (error) {
            }

            all[this.ieee] = {datapoints, schedules: this.rawSchedules, boostSetting: this.boostSetting, lastSeen: this.lastSeen, updatedAt: this.updatedAt};

            try {
                fs.writeFileSync(`${STATE_FILE}.tmp`, JSON.stringify(all, null, 1));
                fs.renameSync(`${STATE_FILE}.tmp`, STATE_FILE);
            } catch (error) {
                console.error(`Radiator valve ${this.did}: cannot save its state`, error);
            }
        }, 5_000);
    }

    // Why nothing can go out now, or null when it can.
    private unreachable(): string | null
    {
        if (this.nwk === null) {
            return 'The valve has not been heard from yet';
        }
        if (this.sender === null) {
            return 'The gateway has not been heard from yet, wait a minute';
        }
        return null;
    }

    private send(payload: Buffer): boolean
    {
        if (this.sender === null || this.nwk === null) {
            return false;
        }

        return this.sender(this.nwk, payload);
    }

    // Writes the boost time back unchanged: the valve answers with everything it has held back.
    // A pending write does the same, and boost itself is left alone.
    public refresh(): CallResult
    {
        const reason = this.unreachable();
        if (reason !== null) {
            return {code: -1, data: {error: reason}};
        }

        if (this.pending.size > 0 || this.state.get(DP.preset) === BOOST) {
            return {code: 0, data: {}};
        }

        const boostTime = this.boostSetting ?? DEFAULT_BOOST_TIME;

        return this.send(this.encoder.setData({dp: DP.boostTime, type: TuyaType.Value, value: boostTime}))
            ? {code: 0, data: {}}
            : {code: -1, data: {error: 'The gateway is not connected'}};
    }

    private write(datapoint: TuyaDatapoint): CallResult
    {
        const reason = this.unreachable();
        if (reason !== null) {
            return {code: -1, data: {error: reason}};
        }

        const old = this.pending.get(datapoint.dp);
        if (old) {
            clearTimeout(old.timer);
            this.pending.delete(datapoint.dp);
        }

        if (!this.send(this.encoder.setData(datapoint))) {
            this.commit();
            return {code: -1, data: {error: 'The gateway is not connected'}};
        }

        const attempt = (attempts: number) => {
            if (attempts > 1) {
                this.send(this.encoder.setData(datapoint));
            }

            const timer = setTimeout(() => {
                if (attempts < ATTEMPTS) {
                    console.log(`Radiator valve ${this.did}: no echo for dp ${datapoint.dp}, sending again`);
                    attempt(attempts + 1);
                } else {
                    console.log(`Radiator valve ${this.did}: dp ${datapoint.dp} was never confirmed`);
                    this.pending.delete(datapoint.dp);
                    this.commit();
                }
            }, RETRY_AFTER);

            this.pending.set(datapoint.dp, {datapoint, attempts, timer});
        };

        attempt(1);
        this.commit();

        return {code: 0, data: {properties: this.properties}};
    }

    async call(method: string, params: object): Promise<CallResult> {
        const args = params as {[key: string]: any};

        switch (method) {
            case 'setTemperature': {
                const value = Number(args.value);
                const min = this.state.get(DP.minTemperature) ?? 5;
                const max = this.state.get(DP.maxTemperature) ?? 35;

                if (!Number.isFinite(value) || value < min || value > max) {
                    return {code: -1, data: {error: `Temperature must be ${min}..${max}`}};
                }

                // Only manual takes a set point: comfort, eco and the rest hold their own and answer
                // a write with it (20.5° asked in comfort came back as 20°, 2026-11-26). So the
                // valve goes to manual first, as it does itself when its buttons change the setting.
                const preset = this.pending.get(DP.preset)?.datapoint.value ?? this.state.get(DP.preset);
                if (preset !== MANUAL) {
                    const switched = this.write({dp: DP.preset, type: TuyaType.Enum, value: MANUAL});
                    if (switched.code !== 0) {
                        return switched;
                    }
                }

                // The valve steps by half a degree.
                return this.write({dp: DP.setpoint, type: TuyaType.Value, value: Math.round(value * 2) * 5});
            }

            case 'setPreset': {
                const index = PRESETS.indexOf(args.value);

                if (index < 0) {
                    return {code: -1, data: {error: `Preset must be one of ${PRESETS.join(', ')}`}};
                }

                return this.write({dp: DP.preset, type: TuyaType.Enum, value: index});
            }

            case 'setChildLock': {
                if (typeof args.value !== 'boolean') {
                    return {code: -1, data: {error: 'Bad parameter "value"'}};
                }

                return this.write({dp: DP.childLock, type: TuyaType.Bool, value: args.value});
            }

            case 'setWindowDetection': {
                if (typeof args.value !== 'boolean') {
                    return {code: -1, data: {error: 'Bad parameter "value"'}};
                }

                // Always all three bytes: given only the switch, the valve fills the drop and the
                // minutes with junk (121° in 1 min, 2026-11-26). Keep what it has while that is
                // sane, else the factory 5° in 10 min.
                const current = this.state.get(DP.windowDetection) as Buffer | undefined;
                const sane = (value: any, min: number, max: number) => Number.isInteger(value) && value >= min && value <= max;
                const temperature = sane(args.temperature, 1, 20) ? args.temperature
                    : current && sane(current[1], 1, 20) ? current[1] : WINDOW_DROP;
                const minutes = sane(args.minutes, 1, 60) ? args.minutes
                    : current && sane(current[2], 1, 60) && current[1] <= 20 ? current[2] : WINDOW_MINUTES;

                return this.write({dp: DP.windowDetection, type: TuyaType.Raw, value: Buffer.from([args.value ? 1 : 0, temperature, minutes])});
            }

            case 'refresh': {
                return this.refresh();
            }
        }

        return {code: -1, data: {error: 'Bad method'}};
    }

    handleZigbeeReport(update: ZigbeeParam[], quality: ZigbeeQuality): void
    {
    }

    handleZigbeeHeartbeat(update: ZigbeeParam[], quality: ZigbeeQuality): void
    {
    }
}

function sameValue(a: TuyaDatapoint['value'], b: TuyaDatapoint['value']): boolean
{
    return Buffer.isBuffer(a) && Buffer.isBuffer(b) ? a.equals(b) : a === b;
}

// Six switch points; the top two bits of the hour carry flags. Zigbee2MQTT reads 0x40 as the
// period in force now; either bit counts here.
function parseSchedule(data: Buffer): SchedulePoint[]
{
    const points: SchedulePoint[] = [];

    for (let i = 0; i + 3 <= data.length && points.length < 6; i += 3) {
        const hour = data[i] & 0x3f;
        const point: SchedulePoint = {
            time: `${String(hour).padStart(2, '0')}:${String(data[i + 1]).padStart(2, '0')}`,
            temperature: data[i + 2],
        };

        if (data[i] & 0xc0) {
            point.current = true;
        }

        points.push(point);
    }

    return points;
}

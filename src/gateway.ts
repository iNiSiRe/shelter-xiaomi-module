import {ChildDevice, ChildDeviceFactory} from "./childDevice";
import {RawZigbeeMessage, ZigbeeHeartbeat, ZigbeeObserver, ZigbeeReport} from "./zigbee";
import {RadiatorValve} from "./radiatorValve";
import {TUYA_CLUSTER} from "./tuya";

// A Tuya device the gateway cannot pair on its own (see radiatorValve.ts), named in xiaomi.yml.
export type TuyaDeviceConfig = {ieee: string, model?: string, nwk?: string | number};
import {MiioDevice} from "./device";
import {CallResult, ShelterDevice} from "shelter-core/module";

export class XiaomiGateway extends ShelterDevice
{
    private readonly miio: MiioDevice;

    private readonly observer: ZigbeeObserver;

    private devices: Array<ChildDevice> = [];

    private readonly valves: Array<RadiatorValve> = [];

    // The Silabs host's own EUI, which its MQTT topics carry; known from its first message.
    private gatewayEui: string | null = null;

    private alarm: boolean = false;

    private updatedAt: number = 0;

    constructor(
        host: string,
        token: string,
        public readonly id: string,
        public readonly model: string,
        private readonly did: string,
        tuyaDevices: Array<TuyaDeviceConfig> = [],
        private readonly childFactory: ChildDeviceFactory = new ChildDeviceFactory()
    ) {
        super(id, model);

        this.miio = new MiioDevice(host, token);

        for (const config of Array.isArray(tuyaDevices) ? tuyaDevices : []) {
            // YAML reads an unquoted 0x… as a number, which an EUI-64 does not survive: quote it.
            const ieee = typeof config?.ieee === 'string' ? normalizeEui(config.ieee) : null;
            if (ieee === null || !/^[0-9a-f]{16}$/.test(ieee)) {
                console.error('Xiaomi gateway: skipping a tuya device, its ieee must be 16 hex digits in quotes', JSON.stringify(config));
                continue;
            }

            const valve = new RadiatorValve(`lumi.${ieee}`, config.model ?? 'moes.hy368', ieee);

            const nwk = normalizeNwk(config.nwk);
            if (nwk !== null) {
                valve.hint(nwk);
            } else if (config.nwk !== undefined) {
                console.error('Xiaomi gateway: ignoring a bad nwk', JSON.stringify(config));
            }

            this.valves.push(valve);
        }

        if (!Array.isArray(tuyaDevices)) {
            console.error('Xiaomi gateway: `tuya` must be a list');
        }

        this.observer = new ZigbeeObserver(host);
        this.observer.on('report', this.handleReport.bind(this));
        this.observer.on('heartbeat', this.handleHeartbeat.bind(this));
        this.observer.on('gateway', this.handleGatewayEui.bind(this));
        this.observer.on('raw', this.handleRawMessage.bind(this));
    }

    get properties(): object {
        return {
            alarm: this.alarm,
            updatedAt: this.updatedAt
        };
    }

    public async setup()
    {
        this.observer.start();
        await this.loadDevices();
    }

    public getChildDevices(): Array<ChildDevice>
    {
        return [...this.devices, ...this.valves];
    }

    private handleGatewayEui(eui: string): void
    {
        if (this.gatewayEui !== null) {
            return;
        }

        this.gatewayEui = eui;

        for (const valve of this.valves) {
            valve.attach((nwk, payload) => this.observer.sendCommands(eui, [
                `raw 0x${TUYA_CLUSTER.toString(16).toUpperCase()} {${payload.toString('hex')}}`,
                `send ${nwk} 1 1`,
            ]));
        }
    }

    private handleRawMessage(message: RawZigbeeMessage, eui: string): void
    {
        if (parseInt(message.clusterId, 16) !== TUYA_CLUSTER || !message.APSPlayload) {
            return;
        }

        const nwk = normalizeNwk(message.sourceAddress);
        if (nwk === null) {
            return;
        }

        // Now and then the Silabs host hands a frame over with the short address only, the EUI all
        // zeros (XiaomiGateway3 handles the same): then the address the valve was heard from decides.
        const ieee = message.eui64 ? normalizeEui(message.eui64) : UNKNOWN_EUI;
        const valve = ieee !== UNKNOWN_EUI
            ? this.valves.find(valve => valve.ieee === ieee)
            : this.valves.find(valve => valve.address === nwk);

        if (!valve) {
            return;
        }

        this.handleGatewayEui(eui);

        valve.handleTuyaMessage(
            nwk,
            Buffer.from(message.APSPlayload.replace(/^0x/i, ''), 'hex'),
            typeof message.rssi === 'number' ? message.rssi : null,
        );
    }

    private async loadDevices()
    {
        this.devices = [];
        let total = 0;
        let loaded = 0;

        do {
            const list = await this.getDeviceList();

            if (list.length > 0) {
                total = list[0].total;
            }

            loaded += list.length;

            for (const subDevice of list) {
                const device = this.childFactory.create(subDevice.did, subDevice.model);

                if (!device) {
                    continue;
                }

                this.devices.push(device);
            }
        } while (loaded < total);

        console.log('Xiaomi gateway: child devices loaded', `count=${this.devices.length}`);
    }

    private async getDeviceList(): Promise<Array<{did: string, model: string, num: number, total: number}>>
    {
        let result = null;
        do {
            result = await this.miio.call('get_device_list', []);
        } while (result.code !== 0)

        return result.data;
    }

    private handleReport(report: ZigbeeReport): void
    {
        for (const device of this.devices) {
            if (device.did === report.did) {
                device.handleZigbeeReport(report.params, {rssi: report.rssi, zseq: report.zseq});
                console.log('Handle ZigbeeReport', device.did, device.model, device.properties);
            }
        }
    }

    private handleHeartbeat(heartbeat: ZigbeeHeartbeat): void
    {
        for (const update of heartbeat.params) {
            for (const device of this.devices) {
                if (device.did === update.did) {
                    device.handleZigbeeHeartbeat(update.res_list, {rssi: heartbeat.rssi, zseq: update.zseq});
                    console.log('Handle ZigbeeHeartbeat', device.did, device.model, device.properties);
                }
            }
        }
    }

    public async triggerAlarm(enable: boolean, duration: number|null = null)
    {
        const result = await this.miio.call('set_properties', [{
            did: this.did.toString(),
            siid: 3,
            piid: 22,
            value: enable ? 1 : 0
        }]);

        if (result.code === 0) {
            this.alarm = enable;
            this.updatedAt = Date.now();
            this.commit();
        }

        if (duration !== null) {
            setTimeout(() => this.triggerAlarm(false), duration * 1000);
        }

        return result;
    }

    async call(method: string, params: object): Promise<CallResult> {
        switch (method) {
            case 'triggerAlarm': {
                const args = params as { enable?: boolean, duration?: number };

                if (args.enable === undefined) {
                    return {code: -1, data: {error: 'Bad parameter "enable"'}};
                }

                const result = await this.triggerAlarm(args.enable, args.duration ?? null);

                return {code: 0, data: {properties: this.properties}};
            }

            case 'miio.call': {
                const args = params as {method?: string, params?: any};

                if (args.method === undefined || args.params === undefined) {
                    return {code: -1, data: {error: 'Bad parameters'}};
                }

                const result = await this.miio.call(args.method, args.params);

                return {code: 0, data: result};
            }

            default: {
                return {code: -1, data: {error: 'Bad method'}};
            }
        }
    }
}

const UNKNOWN_EUI = '0000000000000000';

function normalizeEui(eui: string): string
{
    return eui.replace(/^0x/i, '').toLowerCase().padStart(16, '0');
}

// The Silabs CLI wants the short address as 0x-prefixed hex; YAML may hand over a number.
function normalizeNwk(nwk: unknown): string | null
{
    if (typeof nwk === 'number' && Number.isInteger(nwk) && nwk >= 0 && nwk <= 0xffff) {
        return `0x${nwk.toString(16).padStart(4, '0')}`;
    }

    if (typeof nwk === 'string' && /^(0x)?[0-9a-f]{1,4}$/i.test(nwk.trim())) {
        return `0x${nwk.trim().replace(/^0x/i, '').toLowerCase().padStart(4, '0')}`;
    }

    return null;
}

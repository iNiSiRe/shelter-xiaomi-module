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

        for (const config of tuyaDevices) {
            const ieee = normalizeEui(String(config.ieee));
            const valve = new RadiatorValve(`lumi.${ieee}`, config.model ?? 'moes.hy368', ieee);
            // YAML reads an unquoted 0xfda8 as a number.
            if (typeof config.nwk === 'number') {
                valve.hint(`0x${(config.nwk as number).toString(16).padStart(4, '0')}`);
            } else if (config.nwk) {
                valve.hint(String(config.nwk));
            }
            this.valves.push(valve);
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
        if (parseInt(message.clusterId, 16) !== TUYA_CLUSTER || !message.eui64 || !message.APSPlayload) {
            return;
        }

        const ieee = normalizeEui(message.eui64);
        const valve = this.valves.find(valve => valve.ieee === ieee);

        if (!valve) {
            return;
        }

        this.handleGatewayEui(eui);
        valve.handleTuyaMessage(
            message.sourceAddress.toLowerCase(),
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

function normalizeEui(eui: string): string
{
    return eui.replace(/^0x/i, '').toLowerCase().padStart(16, '0');
}

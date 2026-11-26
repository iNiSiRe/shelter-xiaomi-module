import {EventEmitter} from "events";
import * as mqtt from "mqtt";

export type ZigbeeQuality = {rssi: number, zseq: number};
export type ZigbeeParam = { res_name: string, value: any };
export type ZigbeeReport = {id: number, time: number, rssi: number, zseq: number, did: string, params: [ZigbeeParam]};
export type ZigbeeHeartbeat = {id: number, time: number, rssi: number, params: [{did: string, zseq: number, res_list: [ZigbeeParam]}]};
// A frame as the gateway's Silabs host received it, for devices the gateway's own software does not know.
export type RawZigbeeMessage = {
    sourceAddress: string, eui64: string, clusterId: string, sourceEndpoint: string,
    APSPlayload: string, rssi?: number, linkQuality?: number
};

export class ZigbeeObserver extends EventEmitter
{
    private connection?: mqtt.MqttClient;

    constructor(
        private readonly host: string
    ) {
        super();
    }

    public start(): void
    {
        if (this.connection !== undefined) {
            console.error('Started already');
            return;
        }

        this.connection = mqtt.connect('mqtt://' + this.host);
        this.connection.on('message', this.handleMessage.bind(this));
        this.connection.subscribe('zigbee/send');
        this.connection.subscribe('gw/+/MessageReceived');
        this.connection.subscribe('gw/+/heartbeat');
    }

    // Commands for the Silabs host, e.g. `raw 0xEF00 {…}` then `send 0x1234 1 1`.
    public sendCommands(gatewayEui: string, commands: string[]): boolean
    {
        if (this.connection === undefined || !this.connection.connected) {
            return false;
        }

        this.connection.publish(`gw/${gatewayEui}/commands`, JSON.stringify({commands: commands.map(commandcli => ({commandcli}))}));

        return true;
    }

    private handleMessage(topic: string, message: Buffer)
    {
        // gw/<eui>/… comes from the Silabs host; it is not logged, a busy valve would flood the log.
        const gateway = topic.match(/^gw\/([0-9A-Fa-f]{16})\/(MessageReceived|heartbeat)$/);
        if (gateway) {
            this.emit('gateway', gateway[1]);

            if (gateway[2] === 'MessageReceived') {
                let raw: RawZigbeeMessage;
                try {
                    raw = JSON.parse(message.toString());
                } catch (error) {
                    console.error('Zigbee: bad raw message', message.toString().slice(0, 200));
                    return;
                }

                try {
                    this.emit('raw', raw, gateway[1]);
                } catch (error) {
                    console.error('Zigbee: a raw message failed', message.toString().slice(0, 200), error);
                }
            }

            return;
        }

        const object = JSON.parse(message.toString());
        const zigbeeMessage: {cmd: string} = object;

        console.log(zigbeeMessage);

        switch (zigbeeMessage.cmd) {
            case 'report': {
                const report: ZigbeeReport = object;

                const params: Map<string,any> = new Map();
                for (const param of report.params) {
                    params.set(param.res_name, param.value);
                }

                this.emit('report', report);

                break;
            }
            case 'heartbeat': {
                const heartbeat: ZigbeeHeartbeat = object;
                this.emit('heartbeat', heartbeat);
                break;
            }
            default: {
                console.log('Unexpected zigbee message: ', zigbeeMessage);
            }
        }
    }
}
// Tuya's own Zigbee cluster 0xEF00, which TS0601 devices speak instead of the standard clusters.
// A frame is the ZCL header (frame control, sequence, command) followed by the Tuya payload:
// a 16-bit Tuya sequence and then datapoints, each `dp, type, length (16 bit), data`.

export const TUYA_CLUSTER = 0xEF00;

export enum TuyaCommand {
    SetData = 0x00,
    DataResponse = 0x01,
    DataReport = 0x02,
    DataQuery = 0x03,
    TimeSync = 0x24,
}

export enum TuyaType {
    Raw = 0x00,
    Bool = 0x01,
    Value = 0x02,
    String = 0x03,
    Enum = 0x04,
    Bitmap = 0x05,
}

export type TuyaDatapoint =
    | {dp: number, type: TuyaType.Bool, value: boolean}
    | {dp: number, type: TuyaType.Value | TuyaType.Enum | TuyaType.Bitmap, value: number}
    | {dp: number, type: TuyaType.Raw | TuyaType.String, value: Buffer};

export type TuyaFrame = {command: number, datapoints: TuyaDatapoint[]};

export function parseTuyaFrame(payload: Buffer): TuyaFrame | null
{
    if (payload.length < 3) {
        return null;
    }

    const command = payload[2];
    const datapoints: TuyaDatapoint[] = [];

    if (command !== TuyaCommand.DataResponse && command !== TuyaCommand.DataReport) {
        return {command, datapoints};
    }

    let offset = 5;
    while (offset + 4 <= payload.length) {
        const dp = payload[offset];
        const type = payload[offset + 1];
        const length = payload.readUInt16BE(offset + 2);
        const data = payload.subarray(offset + 4, offset + 4 + length);
        offset += 4 + length;

        if (data.length !== length) {
            break;
        }

        switch (type) {
            case TuyaType.Bool:
                datapoints.push({dp, type, value: data[0] === 1});
                break;
            case TuyaType.Value:
                datapoints.push({dp, type, value: length === 4 ? data.readInt32BE(0) : length > 0 ? data.readUIntBE(0, Math.min(length, 6)) : 0});
                break;
            case TuyaType.Enum:
            case TuyaType.Bitmap:
                datapoints.push({dp, type, value: length > 0 ? data.readUIntBE(0, Math.min(length, 6)) : 0});
                break;
            default:
                datapoints.push({dp, type: type === TuyaType.String ? TuyaType.String : TuyaType.Raw, value: Buffer.from(data)});
        }
    }

    return {command, datapoints};
}

// Frames from the coordinator: cluster specific, client to server, no default response.
const FRAME_CONTROL = 0x11;

export class TuyaEncoder
{
    private zclSequence = 0;
    private tuyaSequence = 0;

    private header(command: TuyaCommand): Buffer
    {
        this.zclSequence = (this.zclSequence + 1) & 0xff;
        return Buffer.from([FRAME_CONTROL, this.zclSequence, command]);
    }

    public setData(datapoint: TuyaDatapoint): Buffer
    {
        let data: Buffer;

        switch (datapoint.type) {
            case TuyaType.Bool:
                data = Buffer.from([datapoint.value ? 1 : 0]);
                break;
            case TuyaType.Value:
                data = Buffer.alloc(4);
                data.writeInt32BE(datapoint.value);
                break;
            case TuyaType.Enum:
                data = Buffer.from([datapoint.value & 0xff]);
                break;
            case TuyaType.Bitmap:
                data = Buffer.alloc(4);
                data.writeUInt32BE(datapoint.value >>> 0);
                break;
            default:
                data = datapoint.value;
        }

        this.tuyaSequence = (this.tuyaSequence + 1) & 0xffff;

        const head = Buffer.alloc(6);
        head.writeUInt16BE(this.tuyaSequence, 0);
        head[2] = datapoint.dp;
        head[3] = datapoint.type;
        head.writeUInt16BE(data.length, 4);

        return Buffer.concat([this.header(TuyaCommand.SetData), head, data]);
    }

    // Asks the device to report every datapoint it has.
    public query(): Buffer
    {
        return this.header(TuyaCommand.DataQuery);
    }

    // The answer to the device's time request: UTC and local time, seconds since 1970.
    public timeSync(now: Date = new Date()): Buffer
    {
        const utc = Math.floor(now.getTime() / 1000);
        const local = utc - now.getTimezoneOffset() * 60;

        const body = Buffer.alloc(10);
        body.writeUInt16BE(8, 0);
        body.writeUInt32BE(utc, 2);
        body.writeUInt32BE(local, 6);

        return Buffer.concat([this.header(TuyaCommand.TimeSync), body]);
    }
}

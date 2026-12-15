import { _decorator, CCInteger, CCString } from 'cc';
import { NetBehavior } from '../../sync/cocos/NetBehavior';
import {
    ContainerKind,
    multicastRpc,
    netClass,
    replicated,
    serverRpc,
} from '../../sync/SyncUtil';

const { ccclass, property } = _decorator;

@ccclass('SyncCube')
@netClass('SyncCube')
export default class SyncCube extends NetBehavior {
    @replicated({ onRep: 'onCubeStateRep' })
    @property({ type: CCString })
    public cubeName: string = 'cube';

    @replicated({ onRep: 'onCubeStateRep' })
    @property({ type: CCInteger })
    public cubeX: number = 0;

    @property({ type: CCInteger })
    public dontSync: number = 0;

    @replicated({
        container: ContainerKind.Array,
        elementType: Number,
        onRep: 'onCubeStateRep',
    })
    @property([CCInteger])
    public cubePos: number[] = [0, 0, 0];

    /** 诊断计数器：每次 @replicated 属性触发 onCubeStateRep 时递增。 */
    public onRepCount: number = 0;

    /** 诊断日志：记录客户端或 Listen-Server 收到的多播特效事件。 */
    public multicastEffects: string[] = [];

    public override onLoad(): void {
        this.cubeName = 'cube' + Math.floor(Math.random() * 1000);
        this.cubeX = Math.floor(Math.random() * 1000);
        this.cubePos = [
            Math.floor(Math.random() * 1000),
            Math.floor(Math.random() * 1000),
            Math.floor(Math.random() * 1000),
        ];
        this.dontSync = Math.floor(Math.random() * 1000);
    }

    protected onCubeStateRep(_newVal?: any, _oldVal?: any): void {
        this.onRepCount += 1;
    }

    /**
     * 属主客户端 -> 服务端 RPC，演示权威状态修改与多播特效触发。
     * 传入可选参数便于确定性测试；省略时随机生成状态。
     */
    @serverRpc({ reliable: true })
    public requestRandomize(newName?: string, newX?: number, newPos?: number[]): void {
        this.cubeName = newName ?? 'cube' + Math.floor(Math.random() * 1000);
        this.cubeX = newX ?? Math.floor(Math.random() * 1000);
        if (Array.isArray(newPos) && newPos.length >= 3) {
            this.cubePos[0] = newPos[0];
            this.cubePos[1] = newPos[1];
            this.cubePos[2] = newPos[2];
        } else {
            this.cubePos[0] = Math.floor(Math.random() * 1000);
            this.cubePos[1] = Math.floor(Math.random() * 1000);
            this.cubePos[2] = Math.floor(Math.random() * 1000);
        }
        this.onRandomizedFx(this.cubeName);
    }

    @multicastRpc({ reliable: false })
    public onRandomizedFx(name: string): void {
        if (this.isDedicatedServer) return;
        this.multicastEffects.push(name);
    }
}

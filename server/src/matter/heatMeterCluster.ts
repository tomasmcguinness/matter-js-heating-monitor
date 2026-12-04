// The heat meter's manufacturer-specific cluster (firmware
// main/clusters/heat_meter_cluster.h): one cluster on the heat meter endpoint
// with the four readings the monitor needs, all nullable.
//
//   0x0000 Flow              int32  l/h
//   0x0001 FlowTemperature   int32  0.01 degC
//   0x0002 ReturnTemperature int32  0.01 degC
//   0x0003 Power             int64  mW
//
// The controller is given a Matter model extended with this cluster
// (ControllerBehavior `matter`), so a peer's attributes arrive by name rather
// than as `attr$0`... The fake devices serve it with HeatMeterServer.

import { ClusterBehavior } from '@matter/main'
import { AttributeModel, ClusterModel, Matter, MatterModel } from '@matter/model'
import { ClusterType } from '@matter/types'

export const HEAT_METER_CLUSTER_ID = 0xfff1fc01

export const HeatMeterModel = new ClusterModel({
  id: HEAT_METER_CLUSTER_ID,
  name: 'HeatMeter',
  revision: 1,
  children: [
    new AttributeModel({ id: 0x0000, name: 'Flow', type: 'int32', quality: 'X', access: 'R V', conformance: 'M', default: null }),
    new AttributeModel({ id: 0x0001, name: 'FlowTemperature', type: 'int32', quality: 'X', access: 'R V', conformance: 'M', default: null }),
    new AttributeModel({ id: 0x0002, name: 'ReturnTemperature', type: 'int32', quality: 'X', access: 'R V', conformance: 'M', default: null }),
    new AttributeModel({ id: 0x0003, name: 'Power', type: 'int64', quality: 'X', access: 'R V', conformance: 'M', default: null }),
  ],
})

/** The standard model plus the heat meter cluster, for the controller. */
export const HeatingMatterModel: MatterModel = (Matter as MatterModel).withClusters(HeatMeterModel)

/** Behavior id the cluster's state is kept under on a peer endpoint. */
export const HEAT_METER_BEHAVIOR_ID = 'heatMeter'

/** Attribute (state property) names, in attribute id order. */
export const HEAT_METER_ATTRS = ['flow', 'flowTemperature', 'returnTemperature', 'power'] as const

/** Server implementation, for the fake heat meter. */
export const HeatMeterServer = ClusterBehavior.for(ClusterType(HeatMeterModel) as never, HeatMeterModel as never)

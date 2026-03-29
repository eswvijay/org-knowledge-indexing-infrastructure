import { InterfaceVpcEndpoint, ISecurityGroup, IVpc, SecurityGroup } from "aws-cdk-lib/aws-ec2";
import { Construct } from "constructs";
import { ARecord, PrivateHostedZone, RecordTarget } from "aws-cdk-lib/aws-route53";
import { RemovalPolicy } from "aws-cdk-lib";
import { InterfaceVpcEndpointTarget } from "aws-cdk-lib/aws-route53-targets";

interface PrivateLinkProps {
  readonly friendlyName: string;
  readonly portOverride?: number;
  readonly endpoint: string;
  readonly serviceName: string;
  readonly vpc: IVpc;
}

export class PrivateLinkService extends Construct {
  readonly dnsRecord: ARecord;
  readonly endpointSecurityGroup: ISecurityGroup;
  readonly hostedZone: PrivateHostedZone;
  readonly vpcEndpoint: InterfaceVpcEndpoint;

  constructor(parent: Construct, id: string, props: PrivateLinkProps) {
    super(parent, id);

    const port = props.portOverride ?? 443;

    this.vpcEndpoint = props.vpc.addInterfaceEndpoint(`${props.friendlyName}-Endpoint`, {
      service: { name: props.serviceName, port },
      privateDnsEnabled: false,
    });
    this.vpcEndpoint.applyRemovalPolicy(RemovalPolicy.RETAIN);

    this.endpointSecurityGroup = SecurityGroup.fromSecurityGroupId(
      this,
      `${props.friendlyName}-SG`,
      this.vpcEndpoint.connections.securityGroups[0].securityGroupId,
    );

    this.hostedZone = new PrivateHostedZone(this, `${props.friendlyName}-Zone`, {
      vpc: props.vpc,
      zoneName: props.endpoint,
    });

    this.dnsRecord = new ARecord(this, `${props.friendlyName}-ARecord`, {
      zone: this.hostedZone,
      target: RecordTarget.fromAlias(new InterfaceVpcEndpointTarget(this.vpcEndpoint)),
      recordName: props.endpoint,
    });
  }
}

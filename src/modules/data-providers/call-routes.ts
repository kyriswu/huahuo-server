import { Type } from '@sinclair/typebox';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { ErrorSchema, success } from '../../contracts/envelope.js';
import { ProviderCallQuery, ProviderCallRates, ProviderCallReport, RateChange } from '../../contracts/provider-calls.js';
import type { AdminRouteGuard } from '../admin/routes.js';
import { Envelope } from '../identity/schemas.js';
import { callRates, callReport, saveCallRate } from './call-report.js';

export function registerCallRoutes(app:FastifyInstance,pool:pg.Pool,{auth,csrf,scope}:AdminRouteGuard) {
  const errors={400:ErrorSchema,401:ErrorSchema,403:ErrorSchema,409:ErrorSchema,503:ErrorSchema};
  const base='/admin/api/v1/link-providers/calls';
  app.get<{Querystring:ProviderCallQuery}>(base,{preHandler:auth,schema:{
    querystring:ProviderCallQuery,response:{200:Envelope(ProviderCallReport),...errors},
  }},async(req,reply)=>{
    reply.header('Cache-Control','no-store');
    return success(await callReport(pool,req.query),req.id);
  });
  app.get(base+'/rates',{preHandler:auth,schema:{response:{200:Envelope(ProviderCallRates),...errors}}},async(req,reply)=>{
    reply.header('Cache-Control','no-store');
    return success(await callRates(pool),req.id);
  });
  app.put<{Body:RateChange}>(base+'/rates',{preHandler:[auth,csrf],schema:{
    body:RateChange,response:{200:Envelope(Type.Object({revision:Type.Integer()})),...errors},
  }},async req=>success(await saveCallRate(pool,scope(req),req.body,req.id),req.id));
}

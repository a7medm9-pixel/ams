import type { AnyRoute } from '../core';
import { adminRoutes } from './admin';
import { authRoutes } from './auth';
import { cashboxRoutes } from './cashbox';
import { financeRoutes } from './finance';
import { customerRoutes, orderRoutes } from './orders';
import { publicRoutes } from './public';
import { opsRoutes } from './ops';
import { reportRoutes } from './reports';
import { purchasingRoutes } from './purchasing';
import { deliveryRoutes, shipmentRoutes } from './shipments';
import { warehouseRoutes } from './warehouse';

export const ROUTES: AnyRoute[] = [...publicRoutes, ...authRoutes, ...customerRoutes, ...orderRoutes, ...purchasingRoutes, ...warehouseRoutes, ...shipmentRoutes, ...deliveryRoutes, ...financeRoutes, ...cashboxRoutes, ...opsRoutes, ...reportRoutes, ...adminRoutes];

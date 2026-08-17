import { RestaurantStatusFilter } from './owner.dto';

export interface RestaurantListQuery {
  page?: number;
  pageSize?: number;
  status?: RestaurantStatusFilter;
  search?: string;
}

export interface RevenueSeriesQuery {
  from?: string;
  to?: string;
  restaurantId?: string;
}

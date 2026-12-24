-- Allow the additional payout coins in orders.
alter table public.orders drop constraint if exists orders_coin_check;
alter table public.orders
  add constraint orders_coin_check
  check (coin in ('btc','ltc','usdttrc20','eth','sol','trx'));

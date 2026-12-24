//! Tests of the Hashlife engine against an independent naive stepper and
//! against well-known facts about classic patterns.

use hashlife::bigint::BigUint;
use hashlife::hashlife::{Rule, Universe};
use hashlife::{naive, patterns};

fn universe(spec: &str, seed: u64) -> (Universe, Vec<(i64, i64)>) {
    let p = patterns::load(spec, seed).unwrap();
    let cells = p.centred();
    let mut u = Universe::new(p.rule);
    u.set_cells(&cells);
    (u, cells)
}

fn cells_of(u: &mut Universe) -> Vec<(i64, i64)> {
    u.cells(10_000_000).unwrap().iter().map(|&(x, y)| (x as i64, y as i64)).collect()
}

fn pop_at(spec: &str, gens: &str) -> String {
    let (mut u, _) = universe(spec, 1);
    u.advance(&BigUint::parse(gens).unwrap()).unwrap();
    u.population().to_string()
}

#[test]
fn soups_match_naive_stepper_at_many_generation_counts() {
    // Powers of two, odd numbers, and numbers with many bits set, so every
    // mix of full-speed and partial jumps is exercised.
    let gens = [0u32, 1, 2, 3, 4, 5, 7, 8, 13, 16, 31, 32, 33, 64, 100, 127, 137, 200, 255, 256, 300];
    for seed in 1..=4u64 {
        let spec = format!("soup:{}x{}:{}", 20 + seed * 7, 40 - seed * 5, 25 + seed * 6);
        for &g in &gens {
            let (mut u, start) = universe(&spec, seed);
            u.advance(&BigUint::from_u64(g as u64)).unwrap();
            let want = naive::run(&start, g, Rule::LIFE);
            assert!(naive::same(&cells_of(&mut u), &want), "{} seed {} after {} generations", spec, seed, g);
            assert_eq!(u.population().to_u128().unwrap() as usize, want.len());
            assert_eq!(u.generation(), &BigUint::from_u64(g as u64));
        }
    }
}

#[test]
fn stepping_in_any_chunking_gives_the_same_universe() {
    let (mut a, start) = universe("soup:40x40", 9);
    let (mut b, _) = universe("soup:40x40", 9);
    let (mut c, _) = universe("soup:40x40", 9);
    // a: one generation at a time; b: 64+32+4+1 in one call; c: big jumps
    // first, then small, changing the step size in between.
    for _ in 0..101 {
        a.step().unwrap();
    }
    b.advance(&BigUint::from_u64(101)).unwrap();
    for j in [6u32, 2, 5, 0] {
        c.set_step_log2(j).unwrap();
        c.step().unwrap();
    }
    let want = naive::run(&start, 101, Rule::LIFE);
    assert!(naive::same(&cells_of(&mut a), &want));
    assert!(naive::same(&cells_of(&mut b), &want));
    assert!(naive::same(&cells_of(&mut c), &want));
    // Canonical nodes: equal universes are the same node, once padded alike.
    assert_eq!(a.population(), c.population());
}

#[test]
fn other_life_like_rules_match_naive_stepper() {
    for rule in ["B36/S23", "B3678/S34678", "B2/S", "23/3"] {
        let rule = Rule::parse(rule).unwrap();
        let start = patterns::soup(30, 30, 40, 5).centred();
        for g in [1u32, 6, 37, 64] {
            let mut u = Universe::new(rule);
            u.set_cells(&start);
            u.advance(&BigUint::from_u64(g as u64)).unwrap();
            assert!(naive::same(&cells_of(&mut u), &naive::run(&start, g, rule)), "{} after {}", rule.name(), g);
        }
    }
    assert!(Rule::parse("B03/S23").is_err());
    assert!(Rule::parse("life").is_err());
    assert_eq!(Rule::parse("b3/s23").unwrap(), Rule::LIFE);
    assert_eq!(Rule::LIFE.name(), "B3/S23");
}

#[test]
fn garbage_collection_does_not_change_results() {
    let (mut plain, start) = universe("soup:48x48", 3);
    plain.advance(&BigUint::from_u64(500)).unwrap();

    // Tiny limit: collections happen in the middle of recursive steps.
    let (mut tight, _) = universe("soup:48x48", 3);
    tight.set_gc_limit(1);
    tight.advance(&BigUint::from_u64(500)).unwrap();
    assert!(tight.gc_count > 10, "expected many collections, got {}", tight.gc_count);
    assert!(tight.node_count() < plain.node_count());

    // Explicit collections and cache clears between steps.
    let (mut poked, _) = universe("soup:48x48", 3);
    for (i, chunk) in [100u64, 150, 250].iter().enumerate() {
        poked.advance(&BigUint::from_u64(*chunk)).unwrap();
        if i % 2 == 0 { poked.gc() } else { poked.clear_cache() }
        let _ = poked.population();
        let _ = poked.bounds();
    }

    let want = naive::run(&start, 500, Rule::LIFE);
    assert!(naive::same(&cells_of(&mut plain), &want));
    assert!(naive::same(&cells_of(&mut tight), &want));
    assert!(naive::same(&cells_of(&mut poked), &want));
    assert_eq!(plain.bounds(), tight.bounds());
}

#[test]
fn glider_moves_one_cell_diagonally_every_four_generations() {
    let (mut u, _) = universe("glider", 1);
    let before = u.bounds().unwrap();
    u.advance(&BigUint::parse("4*10^12").unwrap()).unwrap();
    let after = u.bounds().unwrap();
    assert_eq!(u.population().to_string(), "5");
    assert_eq!(after.x0 - before.x0, 1_000_000_000_000);
    assert_eq!(after.y0 - before.y0, 1_000_000_000_000);
    assert_eq!((after.width(), after.height()), (3, 3));
}

#[test]
fn lwss_travels_at_half_light_speed_and_pentadecathlon_has_period_15() {
    let (mut u, _) = universe("lwss", 1);
    let before = u.bounds().unwrap();
    u.advance(&BigUint::from_u64(4000)).unwrap();
    let after = u.bounds().unwrap();
    assert_eq!((after.x0 - before.x0).abs() + (after.y0 - before.y0).abs(), 2000);
    assert_eq!(u.population().to_string(), "9");

    let (mut u, start) = universe("pentadecathlon", 1);
    for g in 1..=30 {
        u.step().unwrap();
        assert_eq!(naive::same(&cells_of(&mut u), &start), g % 15 == 0, "generation {}", g);
    }
}

#[test]
fn gosper_gun_adds_five_cells_every_thirty_generations() {
    let (mut u, _) = universe("gun", 1);
    u.advance(&BigUint::from_u64(600)).unwrap();
    let mut last = u.population().to_u128().unwrap();
    for _ in 0..50 {
        u.advance(&BigUint::from_u64(30)).unwrap();
        let now = u.population().to_u128().unwrap();
        assert_eq!(now - last, 5);
        last = now;
    }
    // Far future (value also confirmed with Golly 3.3's bgolly).
    assert_eq!(pop_at("gun", "10^15"), "166666666666713");
    // The same rate holds across 10^15 generations, shifted by one period.
    let a = BigUint::parse(&pop_at("gun", "10^15")).unwrap();
    let (mut later, _) = universe("gun", 1);
    later.advance(&BigUint::parse("10^15").unwrap().add(&BigUint::from_u64(30))).unwrap();
    assert_eq!(later.population().checked_sub(&a).unwrap().to_string(), "5");
}

#[test]
fn parallel_guns_grow_at_n_times_the_rate() {
    let p = |g: &str| BigUint::parse(&pop_at("guns:8", g)).unwrap();
    assert_eq!(p("30030").checked_sub(&p("30000")).unwrap().to_string(), "40");
    assert_eq!(p("0").to_string(), "288");
}

#[test]
fn methuselahs_settle_as_documented() {
    assert_eq!(pop_at("r-pentomino", "1103"), "116");
    assert_eq!(pop_at("r-pentomino", "2000"), "116");
    assert_eq!(pop_at("acorn", "5206"), "633");
    assert_eq!(pop_at("acorn", "9000"), "633");
    assert_eq!(pop_at("diehard", "129"), "2");
    assert_eq!(pop_at("diehard", "130"), "0");
    assert_eq!(pop_at("rabbits", "17331"), "1744");
}

#[test]
fn r_pentomino_far_future_is_116_cells_in_an_enormous_box() {
    let (mut u, _) = universe("r-pentomino", 1);
    u.advance(&BigUint::parse("10^33").unwrap()).unwrap();
    assert_eq!(u.population().to_string(), "116");
    let b = u.bounds().unwrap();
    // Gliders move at c/4 diagonally, so the box is about 5 * 10^32 wide.
    assert!(b.width() > 4 * 10u128.pow(32) && b.width() < 6 * 10u128.pow(32));
    assert_eq!(u.generation().to_string(), format!("1{}", "0".repeat(33)));
}

#[test]
fn spacefiller_matches_its_closed_form_population() {
    // From the pattern's notes: ((t+17)^2 + k)/4 with k depending on t mod 4.
    let k = [511u64, 608, 563, 580];
    for t in ["400", "401", "402", "403", "1000000", "1000001", "4*10^9", "10^18"] {
        let tt = BigUint::parse(t).unwrap();
        let r = tt.divrem_small(4).1 as usize;
        let s = tt.add(&BigUint::from_u64(17));
        let want = s.mul(&s).add(&BigUint::from_u64(k[r])).divrem_small(4).0;
        assert_eq!(pop_at("spacefiller", t), want.to_string(), "t = {}", t);
    }
}

#[test]
fn breeder_grows_quadratically() {
    // Values confirmed with Golly 3.3's bgolly.
    assert_eq!(pop_at("breeder", "10^6"), "1302934279");
    assert_eq!(pop_at("breeder", "10^12"), "1302083334180208337404");
    // Doubling time multiplies the population by four (to within 1%).
    let a = BigUint::parse(&pop_at("breeder", "2^40")).unwrap().to_f64();
    let b = BigUint::parse(&pop_at("breeder", "2^41")).unwrap().to_f64();
    assert!((b / a - 4.0).abs() < 0.04, "ratio {}", b / a);
}

#[test]
fn switch_engines_grow_linearly_forever() {
    // Populations at generation 10^9, confirmed with Golly 3.3's bgolly.
    for (name, want) in [("infinite-10", "111111183"), ("infinite-5x5", "111111225"), ("infinite-1row", "222222476")] {
        let got = pop_at(name, "10^9");
        assert_eq!(got, want, "{}", name);
        let a = BigUint::parse(&got).unwrap().to_f64();
        let b = BigUint::parse(&pop_at(name, "2*10^9")).unwrap().to_f64();
        assert!((b / a - 2.0).abs() < 0.01, "{} ratio {}", name, b / a);
    }
}

#[test]
fn populations_beyond_128_bits_are_exact() {
    // A spacefiller at t = 2^70 - 17 has ((2^70)^2 + k)/4 = 2^138 + small cells.
    let t = BigUint::pow2(70).checked_sub(&BigUint::from_u64(17)).unwrap();
    let (mut u, _) = universe("spacefiller", 1);
    u.advance(&t).unwrap();
    let k = [511u64, 608, 563, 580][t.divrem_small(4).1 as usize];
    let want = BigUint::pow2(140).add(&BigUint::from_u64(k)).divrem_small(4).0;
    assert_eq!(u.population(), want);
    assert!(u.population().bits() > 128);
}

#[test]
fn limits_are_reported_not_panicked() {
    let (mut u, _) = universe("glider", 1);
    assert!(u.set_step_log2(500).is_err());
    assert!(u.advance(&BigUint::pow2(300)).is_err());
    assert!(patterns::load("no-such-pattern", 1).is_err());
    assert!(patterns::load("soup:0x5", 1).is_err());
    assert!(patterns::load("guns:zero", 1).is_err());
    // Same seed, same soup; different seed, different soup.
    assert_eq!(patterns::soup(50, 50, 37, 7).cells, patterns::soup(50, 50, 37, 7).cells);
    assert_ne!(patterns::soup(50, 50, 37, 7).cells, patterns::soup(50, 50, 37, 8).cells);
}
